export const VIDCORE_ORIGIN = 'https://vidcore.io';

export interface EmbedSource {
  id: 'server1' | 'server2';
  name: string;
  shortName: string;
  provider: string;
  url: string;
  priority: number;
}

export const embedService = {
  getSources(
    tmdbId: string, 
    type: 'movie' | 'tv', 
    season?: string | number, 
    episode?: string | number, 
    _imdbId?: string,
    startTime: number = 0
  ): EmbedSource[] {
    const s = season ?? 1;
    const e = episode ?? 1;
    const startAtParam = startTime > 0 ? `&startAt=${Math.floor(startTime)}` : '';

    // Server 1: EmbedMaster Player (embedmaster.link)
    const embedMasterUrl = type === 'movie'
      ? `https://embedmaster.link/movie/${tmdbId}`
      : `https://embedmaster.link/tv/${tmdbId}/${s}/${e}`;

    // Server 2: VidCore Player
    const vidcoreUrl = type === 'movie'
      ? `${VIDCORE_ORIGIN}/movie/${tmdbId}?autoPlay=true&theme=E50914${startAtParam}`
      : `${VIDCORE_ORIGIN}/tv/${tmdbId}/${s}/${e}?autoPlay=true&theme=E50914${startAtParam}`;

    return [
      {
        id: 'server2',
        name: 'Server 2 (VidCore)',
        shortName: 'Server 2',
        provider: 'VidCore',
        url: vidcoreUrl,
        priority: 1
      },
      {
        id: 'server1',
        name: 'Server 1 (EmbedMaster)',
        shortName: 'Server 1',
        provider: 'EmbedMaster',
        url: embedMasterUrl,
        priority: 2
      }
    ];
  }
};


