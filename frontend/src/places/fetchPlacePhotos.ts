import { env } from '../config/env'
import { logger } from '../config/logger'
import { getMessengerKind } from '../platform/messenger'
import type { Place } from './places'

const WIKIPEDIA_API = env.places.wikipediaApiUrl
/** Backend-прокси Wikipedia: только для MAX, где прямой доступ бывает закрыт. */
const WIKIPEDIA_PROXY = `${env.apiBaseUrl}/api/v1/wiki/proxy`
const PHOTO_WIDTH = 640
/** Показываем все фото, которые отдала Wikipedia, но не больше шести. */
const MAX_PHOTOS = 6
/** Сколько файлов запрашиваем у статьи, чтобы после фильтра осталось достаточно. */
const MAX_FILES = 20
const REQUEST_TIMEOUT_MS = 8_000

/** Служебные картинки статьи: логотипы, иконки, марки, схемы, гербы и т.п. */
const SERVICE_FILE_PATTERN =
  /(commons-logo|wiki|icon|logo|flag|coat[ _]of[ _]arms|symbol|question[ _]book|edit-clear|ambox|portal|disambig|nuvola|locator|map[ _]of|stamp|postage|banknote|coin|марк[аи]|монет|герб|флаг|эмблем|diagram|scheme|карта)/i

/** Минимальный размер: мелкие картинки — это значки и миниатюры, а не фото. */
const MIN_PHOTO_WIDTH = 400
const MIN_PHOTO_HEIGHT = 280

/** Оставляем только растровые фото: SVG обычно оказываются схемами и значками. */
const PHOTO_FILE_PATTERN = /\.(jpe?g|png|webp)(\?|$)/i

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/["'`«»]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (v: number) => (v * Math.PI) / 180
  const R = 6371000
  const dLat = toRad(lat2 - lat1)
  const dLon = toRad(lon2 - lon1)
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2)
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

function nameSimilarity(a: string, b: string): number {
  const na = normalizeName(a)
  const nb = normalizeName(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (na.includes(nb) || nb.includes(na)) return 0.85
  const ta = new Set(na.split(' ').filter((t) => t.length > 2))
  const tb = new Set(nb.split(' ').filter((t) => t.length > 2))
  if (!ta.size || !tb.size) return 0
  let common = 0
  for (const t of ta) if (tb.has(t)) common += 1
  return common / Math.max(ta.size, tb.size)
}

interface GeoCandidate {
  title: string
  lat: number
  lon: number
  thumbnail?: string
  distance: number
}

interface WikipediaPagesResponse {
  query?: {
    pages?: Record<
      string,
      {
        pageid?: number
        title?: string
        images?: Array<{ title: string }>
        imageinfo?: Array<{
          thumburl?: string
          url?: string
          width?: number
          height?: number
          thumbwidth?: number
          thumbheight?: number
        }>
      }
    >
  }
}

/** Уже загруженные фото: повторный выбор объекта не дёргает Wikipedia. */
const photoCache = new Map<string, string[]>()


/** Паузы перед повтором при 429: Wikipedia ограничивает частоту запросов. */
const RETRY_DELAYS_MS = [1_000, 2_500]

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

async function fetchWikipedia<T>(
  params: Record<string, string>,
  signal?: AbortSignal
): Promise<T> {
  const body = new URLSearchParams({ ...params, format: 'json', origin: '*' })
  try {
    return await fetchWikipediaFrom<T>(WIKIPEDIA_API, body, signal)
  } catch (error) {
    // Прокси включаем только для MAX: в Telegram прямой запрос работает.
    if (signal?.aborted || getMessengerKind() !== 'max') throw error
    return fetchWikipediaFrom<T>(WIKIPEDIA_PROXY, body, signal)
  }
}

async function fetchWikipediaFrom<T>(
  endpoint: string,
  body: URLSearchParams,
  signal?: AbortSignal
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const controller = new AbortController()
    const abortFromCaller = () => controller.abort()
    signal?.addEventListener('abort', abortFromCaller, { once: true })
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

    try {
      // POST: длинные списки названий файлов не помещаются в URL.
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
        signal: controller.signal,
      })

      if (response.status === 429 && attempt < RETRY_DELAYS_MS.length) {
        await delay(RETRY_DELAYS_MS[attempt])
        continue
      }

      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return (await response.json()) as T
    } finally {
      window.clearTimeout(timer)
      signal?.removeEventListener('abort', abortFromCaller)
    }
  }
}

/** Ключ для дедупликации: одно и то же фото в разных размерах. */
function photoKey(url: string): string {
  return url.split('/').pop() ?? url
}

/** Главное фото объекта остаётся первым, дополнительные идут следом. */
function mergePhotos(existing: string[], fetched: string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []

  for (const url of [...existing, ...fetched]) {
    if (!url) continue
    const key = photoKey(url)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(url)
    if (result.length >= MAX_PHOTOS) break
  }

  return result
}

async function fetchPhotosByTitle(title: string, signal?: AbortSignal): Promise<string[]> {
  const filesResponse = await fetchWikipedia<WikipediaPagesResponse>(
    {
      action: 'query',
      prop: 'images',
      imlimit: String(MAX_FILES),
      redirects: '1',
      titles: title,
    },
    signal
  )
  const page = Object.values(filesResponse.query?.pages ?? {})[0]
  const files = (page?.images ?? [])
    .map((image) => image.title)
    .filter((t) => PHOTO_FILE_PATTERN.test(t) && !SERVICE_FILE_PATTERN.test(t))
    .slice(0, MAX_FILES)
  if (!files.length) return []

  const infoResponse = await fetchWikipedia<WikipediaPagesResponse>(
    {
      action: 'query',
      prop: 'imageinfo',
      iiprop: 'url|size',
      iiurlwidth: String(PHOTO_WIDTH),
      titles: files.join('|'),
    },
    signal
  )

  const infoByTitle = new Map<string, { url: string; width: number; height: number }>()
  for (const info of Object.values(infoResponse.query?.pages ?? {})) {
    const details = info.imageinfo?.[0]
    const source = details?.thumburl ?? details?.url
    if (!info.title || !source) continue
    infoByTitle.set(info.title, {
      url: source,
      width: details?.thumbwidth ?? details?.width ?? 0,
      height: details?.thumbheight ?? details?.height ?? 0,
    })
  }

  const candidates = files
    .map((file, order) => {
      const info = infoByTitle.get(file)
      if (!info) return null
      if (info.width && info.width < MIN_PHOTO_WIDTH) return null
      if (info.height && info.height < MIN_PHOTO_HEIGHT) return null
      return { ...info, order }
    })
    .filter((item): item is { url: string; width: number; height: number; order: number } => item !== null)

  candidates.sort((a, b) => {
    const aLandscape = a.width >= a.height * 1.15 ? 0 : 1
    const bLandscape = b.width >= b.height * 1.15 ? 0 : 1
    return aLandscape - bLandscape || a.order - b.order
  })
  return candidates.slice(0, MAX_PHOTOS).map((item) => item.url)
}

async function fetchGeoCandidates(place: Place, signal?: AbortSignal): Promise<GeoCandidate[]> {
  const data = await fetchWikipedia<{
    query?: {
      pages?: Record<string, {
        title?: string
        coordinates?: Array<{ lat: number; lon: number }>
        thumbnail?: { source?: string }
      }>
    }
  }>(
    {
      action: 'query',
      generator: 'geosearch',
      ggscoord: `${place.latitude}|${place.longitude}`,
      ggsradius: '250',
      ggslimit: '6',
      prop: 'coordinates|pageimages',
      colimit: 'max',
      piprop: 'thumbnail',
      pithumbsize: String(PHOTO_WIDTH),
      pilimit: '1',
    },
    signal
  ).catch(() => null)

  const candidates: GeoCandidate[] = []
  for (const page of Object.values(data?.query?.pages ?? {})) {
    const coord = page.coordinates?.[0]
    if (!page.title || !coord) continue
    candidates.push({
      title: page.title,
      lat: coord.lat,
      lon: coord.lon,
      thumbnail: page.thumbnail?.source,
      distance: distanceMeters(place.latitude, place.longitude, coord.lat, coord.lon),
    })
  }
  candidates.sort((a, b) => a.distance - b.distance)
  return candidates
}

function pickGeoCandidate(place: Place, candidates: GeoCandidate[]): GeoCandidate | null {
  if (!candidates.length) return null
  // Сначала ищем близкий объект со схожим названием.
  for (const c of candidates) {
    const sim = nameSimilarity(place.name, c.title)
    if (c.distance <= 120 && sim >= 0.25) return c
    if (c.distance <= 250 && sim >= 0.5) return c
  }
  // Иначе берём самый близкий, но только если он реально рядом.
  const nearest = candidates[0]
  if (nearest.distance <= 80) return nearest
  // Для более далёких кандидатов без схожести названия не рискуем.
  return null
}

async function loadPhotos(place: Place, signal?: AbortSignal): Promise<string[]> {
  const pageMatch = /^page\/(\d+)$/.exec(place.id)
  const selectors: Array<Record<string, string>> = []
  if (pageMatch) {
    selectors.push({ pageids: pageMatch[1] })
  } else {
    selectors.push({ titles: place.name })
  }

  let files: string[] = []
  for (const selector of selectors) {
    const filesResponse = await fetchWikipedia<WikipediaPagesResponse>(
      {
        action: 'query',
        prop: 'images',
        imlimit: String(MAX_FILES),
        redirects: '1',
        ...selector,
      },
      signal
    )
    const page = Object.values(filesResponse.query?.pages ?? {})[0]
    files = (page?.images ?? [])
      .map((image) => image.title)
      .filter((title) => PHOTO_FILE_PATTERN.test(title) && !SERVICE_FILE_PATTERN.test(title))
      .slice(0, MAX_FILES)
    if (files.length) break
  }

  // Fallback 1: геопоиск по координатам объекта. Это устойчиво к разным названиям.
  const geoCandidates = await fetchGeoCandidates(place, signal)
  if (!files.length) {
    const geo = pickGeoCandidate(place, geoCandidates)
    if (geo) {
      const geoPhotos = await fetchPhotosByTitle(geo.title, signal).catch(() => [])
      if (geoPhotos.length) return geoPhotos
      if (geo.thumbnail) return [geo.thumbnail]
    }
  }

  // Fallback 2: поиск по названию.
  if (!files.length) {
    const search = await fetchWikipedia<{
      query?: { search?: Array<{ title: string }> }
    }>(
      {
        action: 'query',
        list: 'search',
        srsearch: place.name,
        srlimit: '1',
        srnamespace: '0',
      },
      signal
    ).catch(() => null)
    const foundTitle = search?.query?.search?.[0]?.title
    if (foundTitle && foundTitle !== place.name) {
      const byTitle = await fetchPhotosByTitle(foundTitle, signal).catch(() => [])
      if (byTitle.length) return byTitle
    }
  }

  // Fallback 3: thumbnail ближайшего/найденного по geosearch кандидата или search pageimage.
  if (!files.length) {
    const nearestThumb = geoCandidates.find((c) => c.thumbnail)?.thumbnail
    if (nearestThumb) return [nearestThumb]

    const search = await fetchWikipedia<{
      query?: { pages?: Record<string, { thumbnail?: { source?: string } }> }
    }>(
      {
        action: 'query',
        generator: 'search',
        gsrsearch: place.name,
        gsrlimit: '1',
        gsrnamespace: '0',
        prop: 'pageimages',
        piprop: 'thumbnail',
        pithumbsize: String(PHOTO_WIDTH),
      },
      signal
    ).catch(() => null)
    const thumb = Object.values(search?.query?.pages ?? {})[0]?.thumbnail?.source
    return thumb ? [thumb] : []
  }

  const infoResponse = await fetchWikipedia<WikipediaPagesResponse>(
    {
      action: 'query',
      prop: 'imageinfo',
      iiprop: 'url|size',
      iiurlwidth: String(PHOTO_WIDTH),
      titles: files.join('|'),
    },
    signal
  )

  const infoByTitle = new Map<
    string,
    { url: string; width: number; height: number }
  >()

  for (const info of Object.values(infoResponse.query?.pages ?? {})) {
    const details = info.imageinfo?.[0]
    const source = details?.thumburl ?? details?.url
    if (!info.title || !source) continue

    infoByTitle.set(info.title, {
      // Оставляем thumb.wikimedia.org: upload.wikimedia.org для thumb-путей
      // возвращает ошибку, из-за чего фото не отображались.
      url: source,
      width: details?.thumbwidth ?? details?.width ?? 0,
      height: details?.thumbheight ?? details?.height ?? 0,
    })
  }

  const candidates = files
    .map((file, order) => {
      const info = infoByTitle.get(file)
      if (!info) return null
      if (info.width && info.width < MIN_PHOTO_WIDTH) return null
      if (info.height && info.height < MIN_PHOTO_HEIGHT) return null
      return { ...info, order }
    })
    .filter(
      (
        item
      ): item is { url: string; width: number; height: number; order: number } =>
        item !== null
    )

  // Сначала горизонтальные кадры — они лучше смотрятся в панели.
  candidates.sort((a, b) => {
    const aLandscape = a.width >= a.height * 1.15 ? 0 : 1
    const bLandscape = b.width >= b.height * 1.15 ? 0 : 1
    return aLandscape - bLandscape || a.order - b.order
  })

  return candidates.slice(0, MAX_PHOTOS).map((item) => item.url)
}

/**
 * Догружает фотографии объекта при его выборе (не больше шести).
 * Основное фото из списка сохраняется первым, поэтому панель
 * показывает привычную картинку сразу, а остальные появляются после загрузки.
 */
export async function fetchPlacePhotos(
  place: Place,
  signal?: AbortSignal
): Promise<string[]> {
  const existing = place.images ?? []
  const cached = photoCache.get(place.id)
  if (cached) return mergePhotos(existing, cached)

  const fetched = await loadPhotos(place, signal).catch((err: unknown) => {
    logger.warn('не удалось получить фото из Wikipedia', {
      place: place.name,
      error: String(err),
    })
    return []
  })
  if (!fetched.length) return existing

  photoCache.set(place.id, fetched)
  return mergePhotos(existing, fetched)
}
