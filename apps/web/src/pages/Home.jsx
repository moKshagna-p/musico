import { useCallback } from 'react'
import { useQuery } from '@tanstack/react-query'
import { FaStar } from 'react-icons/fa'
import { FiArrowUpRight } from 'react-icons/fi'
import { Link, useNavigate } from 'react-router-dom'

import AlbumRow from '../components/album/AlbumRow.jsx'
import ArtistName from '../components/ui/ArtistName.jsx'
import Billboard, { WIDE_GUTTER } from '../components/ui/Billboard.jsx'
import PageTransition from '../components/ui/PageTransition.jsx'
import VinylSleeve from '../components/ui/VinylSleeve.jsx'
import { SleeveSkeleton } from '../components/ui/LoadingSkeleton.jsx'
import { homeSectionsQueryOptions } from '../queries/homeSections.js'

const Home = () => {
  const navigate = useNavigate()
  const homeSectionsQuery = useQuery(homeSectionsQueryOptions)

  const mostHappeningAlbums = Array.isArray(homeSectionsQuery.data?.mostHappening?.data)
    ? homeSectionsQuery.data.mostHappening.data
    : []
  const recentAlbums = Array.isArray(homeSectionsQuery.data?.recentReleases?.data)
    ? homeSectionsQuery.data.recentReleases.data
    : []
  const requestErrorMessage = homeSectionsQuery.error?.message ?? null
  const happeningError = requestErrorMessage ?? homeSectionsQuery.data?.mostHappening?.error ?? null
  const recentError = requestErrorMessage ?? homeSectionsQuery.data?.recentReleases?.error ?? null
  const loading = homeSectionsQuery.isLoading && !homeSectionsQuery.data
  const topAlbum = mostHappeningAlbums[0]

  const handleAlbumSelect = useCallback((id, album) => {
    navigate(`/album/${id}`, { state: { from: '/', query: '', album } })
  }, [navigate])

  return (
    <PageTransition bleed>
      <Billboard
        artist={topAlbum?.artists?.[0]}
        cover={topAlbum?.cover}
        gutter={WIDE_GUTTER}
        className={topAlbum || loading ? undefined : 'tablet:min-h-[50svh]'}
      >
        {topAlbum ? (
          <div className="flex flex-col gap-8 md:flex-row md:items-end md:gap-10">
            {/* Phones skip the sleeve: it would cover the artist photo, and the same cover leads the chart row below. */}
            <div className="hidden w-56 shrink-0 pr-16 md:block tablet:w-72 tablet:pr-24">
              <VinylSleeve src={topAlbum.cover} label={topAlbum.discLabel} alt={topAlbum.name} out spin loading="eager" />
            </div>
            <div className="min-w-0 max-w-2xl">
              <p className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-black/30 px-3 py-1 text-xs font-medium text-paper/90 backdrop-blur">
                No. {topAlbum.chartRank ?? 1} on this week&rsquo;s chart
              </p>
              <h1 className="mt-5 text-balance font-display text-5xl leading-[0.92] text-paper tablet:text-7xl">{topAlbum.name}</h1>
              <ArtistName artists={topAlbum.artists} className="mt-4 text-lg font-medium text-paper/85 tablet:text-xl" />
              <p className="mt-1 flex items-center gap-2 text-sm text-paper/60">
                {topAlbum.releaseYear ?? ''}
                {topAlbum.communityRating ? (
                  <span className="inline-flex items-center gap-1"><FaStar aria-hidden="true" className="h-3 w-3" /> {Number(topAlbum.communityRating).toFixed(1)}</span>
                ) : null}
              </p>
              <Link
                to={`/album/${topAlbum.id}`}
                state={{ from: '/', query: '', album: topAlbum }}
                className="mt-8 inline-flex items-center gap-2 rounded-full bg-paper px-6 py-3 text-sm font-semibold text-black transition-transform hover:scale-[1.03]"
              >
                Open album <FiArrowUpRight aria-hidden="true" />
              </Link>
            </div>
          </div>
        ) : !loading ? (
          // The chart failed or came back empty; the rows below explain which.
          <div className="max-w-2xl">
            <h1 className="text-balance font-display text-5xl leading-[0.92] text-paper tablet:text-7xl">Dig through the vault</h1>
            <Link
              to="/discover"
              className="mt-8 inline-flex items-center gap-2 rounded-full bg-paper px-6 py-3 text-sm font-semibold text-black transition-transform hover:scale-[1.03]"
            >
              Discover albums <FiArrowUpRight aria-hidden="true" />
            </Link>
          </div>
        ) : (
          <div aria-hidden="true" className="flex flex-col gap-8 md:flex-row md:items-end md:gap-10">
            <div className="hidden w-56 shrink-0 pr-16 md:block tablet:w-72 tablet:pr-24">
              <SleeveSkeleton out />
            </div>
            <div className="w-full max-w-2xl">
              <div className="skeleton h-[26px] w-44 rounded-full" />
              <div className="skeleton mt-5 h-11 w-full max-w-xl rounded-xl tablet:h-[4.25rem]" />
              <div className="skeleton mt-5 h-5 w-40 rounded-full tablet:h-6" />
              <div className="skeleton mt-2.5 h-3.5 w-16 rounded-full" />
              <div className="skeleton mt-8 h-11 w-40 rounded-full" />
            </div>
          </div>
        )}
      </Billboard>

      <div className="relative z-10 -mt-6 space-y-10 tablet:space-y-14">
        <AlbumRow
          title="Most Happening Right Now"
          note="This week's chart, ranked."
          albums={mostHappeningAlbums}
          loading={loading}
          error={happeningError}
          onSelect={handleAlbumSelect}
          ranked
        />
        <AlbumRow
          title="Recent Releases"
          note="Albums from the last 28 days, newest first."
          albums={recentAlbums}
          loading={loading}
          error={recentError}
          onSelect={handleAlbumSelect}
        />
      </div>
    </PageTransition>
  )
}

export default Home
