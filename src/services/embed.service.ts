export const embedService = {
  getSources(tmdbId: string, type: 'movie' | 'tv', season?: string, episode?: string, imdbId?: string) {
    const sources = [];

    // Primary: Videasy Player
    const videasyBase = 'https://player.videasy.net';
    const videasyUrl = type === 'movie' 
      ? `${videasyBase}/movie/${tmdbId}`
      : `${videasyBase}/tv/${tmdbId}/${season}/${episode}`;
    
    sources.push({
      name: 'Videasy',
      url: `${videasyUrl}?color=E50914&overlay=true&autoplay=true`,
      priority: 1
    });

    // Fallbacks (using IMDB ID if available, otherwise TMDB ID)
    const id = imdbId || tmdbId;

    sources.push({
      name: 'VidSrc To',
      url: type === 'movie' 
        ? `https://vidsrc.to/embed/movie/${id}`
        : `https://vidsrc.to/embed/tv/${id}/${season}/${episode}`,
      priority: 2
    });

    sources.push({
      name: '2Embed',
      url: `https://www.2embed.cc/embed/${id}`,
      priority: 3
    });

    sources.push({
      name: 'MultiEmbed',
      url: `https://multiembed.mov/?video_id=${id}`,
      priority: 4
    });

    return sources;
  }
};
