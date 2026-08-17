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
    const timeParams = startTime > 0 ? `&startAt=${startTime}&t=${startTime}&progress=${startTime}` : '';

    // Server 1: Videasy Player
    const videasyUrl = type === 'movie'
      ? `https://player.videasy.net/movie/${tmdbId}?color=E50914&overlay=true&autoplay=true${timeParams}`
      : `https://player.videasy.net/tv/${tmdbId}/${s}/${e}?color=E50914&overlay=true&autoplay=true&nextEpisode=true${timeParams}`;

    // Server 2: EmbedMaster Player (embedmaster.link)
    const embedMasterUrl = type === 'movie'
      ? `https://embedmaster.link/movie/${tmdbId}`
      : `https://embedmaster.link/tv/${tmdbId}/${s}/${e}`;

    return [
      {
        id: 'server1',
        name: 'Server 1 (Videasy)',
        shortName: 'Server 1',
        provider: 'Videasy',
        url: videasyUrl,
        priority: 1
      },
      {
        id: 'server2',
        name: 'Server 2 (EmbedMaster)',
        shortName: 'Server 2',
        provider: 'EmbedMaster',
        url: embedMasterUrl,
        priority: 2
      }
    ];
  }
};


