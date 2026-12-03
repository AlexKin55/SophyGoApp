package guide

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
	"time"
)

var (
	ErrLocationRequestNotFound = errors.New("location: запрос не найден")
	ErrLocationForbidden       = errors.New("location: запрос принадлежит другому пользователю")
	ErrLocationNotConfigured   = errors.New("location: MAX Bot API не настроен")
)

type LocationStatus string

const (
	LocationPending  LocationStatus = "pending"
	LocationSent     LocationStatus = "sent"
	LocationReceived LocationStatus = "received"
	LocationExpired  LocationStatus = "expired"
	LocationFailed   LocationStatus = "failed"
)

type LocationRequest struct {
	ID        string         `json:"id"`
	UserID    int64          `json:"-"`
	SessionID string         `json:"sessionId,omitempty"`
	Status    LocationStatus `json:"status"`
	Latitude  float64        `json:"latitude,omitempty"`
	Longitude float64        `json:"longitude,omitempty"`
	CreatedAt time.Time      `json:"createdAt"`
	UpdatedAt time.Time      `json:"updatedAt"`
	ExpiresAt time.Time      `json:"expiresAt"`
	Error     string         `json:"error,omitempty"`
}

type LocationSender interface {
	SendLocationRequest(ctx context.Context, userID int64, text string, quick bool) error
}

type LocationManager struct {
	mu       sync.Mutex
	ttl      time.Duration
	sender   LocationSender
	requests map[string]*LocationRequest
	// activeByUser хранит последний активный запрос пользователя.
	activeByUser map[int64]string
}

func NewLocationManager(ttl time.Duration, sender LocationSender) *LocationManager {
	if ttl <= 0 {
		ttl = 5 * time.Minute
	}
	m := &LocationManager{
		ttl:          ttl,
		sender:       sender,
		requests:     make(map[string]*LocationRequest),
		activeByUser: make(map[int64]string),
	}
	go m.cleanupLoop()
	return m
}

func (m *LocationManager) cleanupLoop() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		m.cleanup(time.Now().UTC())
	}
}

func (m *LocationManager) cleanup(now time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, req := range m.requests {
		if now.After(req.ExpiresAt) {
			if req.Status == LocationPending || req.Status == LocationSent {
				req.Status = LocationExpired
				req.UpdatedAt = now
			}
			// Удаляем сильно старые записи, чтобы память не росла.
			if now.Sub(req.ExpiresAt) > 10*time.Minute {
				delete(m.requests, id)
				if m.activeByUser[req.UserID] == id {
					delete(m.activeByUser, req.UserID)
				}
			}
		}
	}
}

func randomID(prefix string) (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(b[:]), nil
}

func (m *LocationManager) Create(ctx context.Context, userID int64, sessionID string) (*LocationRequest, error) {
	if m.sender == nil {
		return nil, ErrLocationNotConfigured
	}
	id, err := randomID("loc_")
	if err != nil {
		return nil, fmt.Errorf("location: id: %w", err)
	}
	now := time.Now().UTC()
	req := &LocationRequest{
		ID:        id,
		UserID:    userID,
		SessionID: sessionID,
		Status:    LocationPending,
		CreatedAt: now,
		UpdatedAt: now,
		ExpiresAt: now.Add(m.ttl),
	}

	m.mu.Lock()
	// Помечаем предыдущий активный запрос как истёкший/заменённый.
	if prevID, ok := m.activeByUser[userID]; ok {
		if prev, exists := m.requests[prevID]; exists {
			if prev.Status == LocationPending || prev.Status == LocationSent {
				prev.Status = LocationExpired
				prev.UpdatedAt = now
			}
		}
	}
	m.requests[id] = req
	m.activeByUser[userID] = id
	m.mu.Unlock()

	if err := m.sender.SendLocationRequest(ctx, userID, "Где Я", true); err != nil {
		m.mu.Lock()
		req.Status = LocationFailed
		req.Error = err.Error()
		req.UpdatedAt = time.Now().UTC()
		m.mu.Unlock()
		return req, err
	}

	m.mu.Lock()
	if req.Status == LocationPending {
		req.Status = LocationSent
		req.UpdatedAt = time.Now().UTC()
	}
	snapshot := *req
	m.mu.Unlock()
	return &snapshot, nil
}

func (m *LocationManager) Get(id string, userID int64) (*LocationRequest, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	req, ok := m.requests[id]
	if !ok {
		return nil, ErrLocationRequestNotFound
	}
	if req.UserID != userID {
		return nil, ErrLocationForbidden
	}
	snapshot := *req
	if time.Now().UTC().After(snapshot.ExpiresAt) && (snapshot.Status == LocationPending || snapshot.Status == LocationSent) {
		snapshot.Status = LocationExpired
	}
	return &snapshot, nil
}

// GetActive возвращает последний запрос пользователя (в т.ч. received), если он ещё не истёк.
func (m *LocationManager) GetActive(userID int64) (*LocationRequest, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	id, ok := m.activeByUser[userID]
	if !ok {
		return nil, false
	}
	req, exists := m.requests[id]
	if !exists {
		return nil, false
	}
	snapshot := *req
	if time.Now().UTC().After(snapshot.ExpiresAt) {
		if snapshot.Status == LocationPending || snapshot.Status == LocationSent {
			snapshot.Status = LocationExpired
		}
		return &snapshot, true
	}
	return &snapshot, true
}

// ResolveByUser сохраняет координаты в последний активный запрос пользователя.
// Возвращает true, если был активный запрос.
func (m *LocationManager) ResolveByUser(userID int64, lat, lon float64) bool {
	now := time.Now().UTC()
	m.mu.Lock()
	defer m.mu.Unlock()
	id, ok := m.activeByUser[userID]
	if !ok {
		return false
	}
	req, exists := m.requests[id]
	if !exists {
		delete(m.activeByUser, userID)
		return false
	}
	if now.After(req.ExpiresAt) || (req.Status != LocationPending && req.Status != LocationSent) {
		return false
	}
	req.Latitude = lat
	req.Longitude = lon
	req.Status = LocationReceived
	req.UpdatedAt = now
	return true
}
