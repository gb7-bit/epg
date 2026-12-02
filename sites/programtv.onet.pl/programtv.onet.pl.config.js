const axios = require('axios')
const cheerio = require('cheerio')
const dayjs = require('dayjs')
const utc = require('dayjs/plugin/utc')
const timezone = require('dayjs/plugin/timezone')
dayjs.extend(utc)
dayjs.extend(timezone)

const DETAIL_DELAY_MS = 1200
const MAX_RETRIES = 4
const BASE_BACKOFF_MS = 2000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

module.exports = {
  delay: 5000,
  site: 'programtv.onet.pl',
  days: 2,
  url: function ({ date, channel }) {
    const currDate = dayjs().utc().startOf('day')
    const day = date.diff(currDate, 'd')

    return `https://programtv.onet.pl/program-tv/${channel.site_id}?dzien=${day}`
  },
  async parser({ content, date }) {
    const programs = []
    const items = parseItems(content)
    for (const item of items) {
      const prev = programs[programs.length - 1]
      const $item = cheerio.load(item)
      let start = parseStart($item, date)
      if (prev) {
        if (start < prev.start) {
          start = start.add(1, 'day')
          date = date.add(1, 'day')
        }
        prev.stop = start
      }
      const stop = start.add(1, 'hour')

      const programUrl = parseProgramUrl($item)
      const details = programUrl ? await loadProgramDetails(programUrl) : null
      let image
      let icon
      if (details && details.image) {
        image = details.image
        icon = image
      }

      programs.push({
        title: parseTitle($item),
        description: parseDescription($item),
        image,
        icon,
        category: parseCategory($item),
        start,
        stop
      })

      if (programUrl) {
        await sleep(DETAIL_DELAY_MS)
      }
    }

    return programs
  },
  async channels() {
    const data = await axios
      .get('https://programtv.onet.pl/stacje', {
        timeout: 15000,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.8'
        }
      })
      .then(r => r.data)
      .catch(err => {
        console.error(err.message)
        return ''
      })

    let channels = []

    const $ = cheerio.load(data)
    $('ul.channelList a').each((i, el) => {
      const name = $(el).text()
      const url = $(el).attr('href')
      const [, site_id] = url.match(/^\/program-tv\/(.*)$/i)

      channels.push({
        lang: 'pl',
        site_id,
        name
      })
    })

    return channels
  }
}

async function loadProgramDetails(url) {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await axios.get(url, {
        timeout: 15000,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.8',
          Referer: 'https://programtv.onet.pl/'
        }
      })

      const $ = cheerio.load(res.data)
      return {
        image: $('meta[property="og:image"]').attr('content')
      }
    } catch (err) {
      const status = err.response && err.response.status
      if (status === 429 && attempt < MAX_RETRIES) {
        const retryAfterHeader = err.response.headers && err.response.headers['retry-after']
        const retryAfterSec = Number(retryAfterHeader)
        const waitMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? retryAfterSec * 1000
            : BASE_BACKOFF_MS * Math.pow(2, attempt) + Math.floor(Math.random() * 500)
        await sleep(waitMs)
        continue
      }

      console.error(`loadProgramDetails error (${status || err.code || 'err'}) for ${url}: ${err.message}`)
      return null
    }
  }

  return null
}

function parseProgramUrl($item) {
  const href = $item('.titles > a').attr('href')
  if (!href) return null
  const url = new URL(href, 'https://programtv.onet.pl')

  return url.href
}

function parseStart($item, date) {
  const timeString = $item('.hours > .hour').text()
  const dateString = `${date.format('MM/DD/YYYY')} ${timeString}`

  return dayjs(dateString, 'MM/DD/YYYY HH:mm').tz('Europe/Warsaw', true).utc()
}

function parseCategory($item) {
  return $item('.titles > .type').text()
}

function parseDescription($item) {
  return $item('.titles > p').text().trim()
}

function parseTitle($item) {
  return $item('.titles > a').text().trim()
}

function parseItems(content) {
  const $ = cheerio.load(content)

  return $('#channelTV > section > div.emissions > ul > li').toArray()
}
