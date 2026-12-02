const dayjs = require('dayjs')

module.exports = {
  site: 'guidatv.lazzy.live',
  days: 2,
  request: {
    cache: {
      ttl: 60 * 60 * 1000 // Scarica il JSON una sola volta l'ora per tutti i canali
    }
  },
  url({ date }) {
    return `https://guidatv.lazzy.live/dati/giorni/${date.format('YYYY-MM-DD')}.json`
  },
  parser({ content, channel }) {
    const programs = []
    const parsed = JSON.parse(content)
    const channelsList = Array.isArray(parsed)
      ? parsed
      : parsed.channels || parsed.canali || Object.values(parsed)

    const channelData = channelsList.find(c => c && c.id === channel.site_id)
    if (!channelData || !Array.isArray(channelData.programmes)) {
      return programs
    }

    for (const item of channelData.programmes) {
      programs.push({
        title: item.title,
        description: item.description || '',
        category: item.category || '',
        icon: item.image || '',
        start: dayjs(item.start),
        stop: dayjs(item.stop)
      })
    }

    return programs
  }
}
