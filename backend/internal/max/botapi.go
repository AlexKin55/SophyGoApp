// Package max — Bot API клиент для отправки сообщений и обработки webhook.
package max

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const defaultBotAPIBaseURL = "https://platform-api.max.ru"

// BotAPIClient отправляет запросы в MAX Bot API.
type BotAPIClient struct {
	token   string
	baseURL string
	client  *http.Client
}

// NewBotAPIClient создаёт клиент MAX Bot API. Пустой token делает клиент неактивным.
func NewBotAPIClient(token string) *BotAPIClient {
	return &BotAPIClient{
		token:   strings.TrimSpace(token),
		baseURL: defaultBotAPIBaseURL,
		client:  &http.Client{Timeout: 15 * time.Second},
	}
}

// Configured сообщает, задан ли токен бота.
func (c *BotAPIClient) Configured() bool {
	return c != nil && c.token != ""
}

// SendLocationRequest отправляет пользователю кнопку запроса геолокации.
// MAX Bot API: POST /messages?user_id=<id> с inline_keyboard/request_geo_location.
func (c *BotAPIClient) SendLocationRequest(ctx context.Context, userID int64, text string, quick bool) error {
	if !c.Configured() {
		return fmt.Errorf("max bot api: токен не задан")
	}
	if userID <= 0 {
		return fmt.Errorf("max bot api: некорректный user_id")
	}
	if strings.TrimSpace(text) == "" {
		text = "Где Я"
	}

	payload := map[string]any{
		"text": "Нажмите кнопку ниже, чтобы отправить вашу геолокацию.",
		"attachments": []map[string]any{
			{
				"type": "inline_keyboard",
				"payload": map[string]any{
					"buttons": [][]map[string]any{
						{
							{
								"type":  "request_geo_location",
								"text":  text,
								"quick": quick,
							},
						},
					},
				},
			},
		},
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("max bot api: marshal: %w", err)
	}

	url := fmt.Sprintf("%s/messages?user_id=%d", strings.TrimRight(c.baseURL, "/"), userID)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("max bot api: request: %w", err)
	}
	req.Header.Set("Authorization", c.token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.client.Do(req)
	if err != nil {
		return fmt.Errorf("max bot api: send: %w", err)
	}
	defer resp.Body.Close()

	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("max bot api: HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
	}
	return nil
}
