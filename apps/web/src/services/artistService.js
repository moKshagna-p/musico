import { z } from 'zod/mini'

import { validatedRequest } from './apiClient.js'
import { API_BASE_URL } from './authClient.js'
import { cleanArtistName } from '../utils/artistName.js'

const HeroArtSchema = z.object({ image: z.url(), video: z.nullable(z.url()) })

const ArtistImageSchema = z.object({
  image: z.nullable(z.url()),
  source: z.nullable(z.enum(['apple', 'fanart', 'deezer'])),
  kind: z.nullable(z.enum(['editorial', 'portrait'])),
  video: z.nullish(z.url()),
  square: z.nullish(HeroArtSchema),
})

// The image endpoint looks up the artist and returns the logo bytes in one request.
export const artistLogoImageUrl = (name) => `${API_BASE_URL}/api/artist-logo/image?name=${encodeURIComponent(cleanArtistName(name))}`

export const getArtistImage = async (name) => {
  const data = await validatedRequest({ url: '/api/artist-image', params: { name: cleanArtistName(name) } }, ArtistImageSchema)
  return data?.image ? { image: data.image, kind: data.kind ?? 'portrait', video: data.video ?? null, square: data.square ?? null } : null
}
