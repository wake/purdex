import { describe, expect, it } from 'vitest'
import { judgeHttp, judgeWebSocket, type Verdict } from './browser-tunnel-guard'

const OK: Verdict = { allow: true }
const no = (why: 'target' | 'upgrade' | 'no-origin' | 'external'): Verdict => ({ allow: false, why })
const TARGET = no('target')
const UPGRADE = no('upgrade')
const NO_ORIGIN = no('no-origin')
const EXTERNAL = no('external')

const LOCAL = 'http://localhost:5173'
const EVIL = 'https://evil.com'
const URL_ = `${LOCAL}/a`

type Headers = Record<string, string | string[] | undefined>
const http = (method: string, headers: Headers, url = URL_) => {
  const all: Headers = { host: 'localhost:5173', ...headers }
  const distinct: NodeJS.Dict<string[]> = {}
  for (const [k, v] of Object.entries(all)) if (v !== undefined) distinct[k] = [v].flat()
  return judgeHttp(method, url, distinct)
}
const NAV = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' }
const site = (v: string) => ({ 'sec-fetch-site': v })

describe('judgeHttp', () => {
  it.each<[string, string, Headers, Verdict]>([
    ['navigation GET from outside', 'GET', { ...NAV, referer: EVIL }, OK],
    ['navigation HEAD', 'HEAD', NAV, OK],
    ['same without mode navigate', 'GET', { ...NAV, 'sec-fetch-mode': 'cors' }, NO_ORIGIN],
    ['same without dest document', 'GET', { ...NAV, 'sec-fetch-dest': 'iframe' }, NO_ORIGIN],
    ['navigation without origin, referer, site', 'GET', { ...NAV, 'sec-fetch-site': undefined }, NO_ORIGIN],
    ['navigation GET, referer only', 'GET', { ...NAV, 'sec-fetch-site': undefined, referer: EVIL }, OK],
    ['navigation POST, origin only', 'POST', { ...NAV, 'sec-fetch-site': undefined, origin: LOCAL }, OK],
    ['navigation POST, loopback origin', 'POST', { ...NAV, origin: LOCAL }, OK],
    ['navigation POST, null origin, same-origin', 'POST', { ...NAV, origin: 'null', ...site('same-origin') }, OK],
    ['navigation POST, null origin, same-site', 'POST', { ...NAV, origin: 'null', ...site('same-site') }, OK],
    ['navigation POST, external origin', 'POST', { ...NAV, origin: EVIL }, EXTERNAL],
    ['navigation POST, null origin, cross-site', 'POST', { ...NAV, origin: 'null' }, EXTERNAL],
    ['navigation POST, null origin, none', 'POST', { ...NAV, origin: 'null', ...site('none') }, EXTERNAL],
    ['navigation POST, loopback referer only', 'POST', { ...NAV, referer: URL_ }, EXTERNAL],
    ['loopback origin', 'GET', { origin: LOCAL }, OK],
    ['loopback referer', 'GET', { referer: URL_ }, OK],
    ['loopback origin across loopback names', 'POST', { origin: 'http://127.0.0.1:1', ...site('cross-site') }, OK],
    ['site same-origin', 'GET', site('same-origin'), OK],
    ['site same-site', 'GET', site('same-site'), OK],
    ['site none', 'GET', site('none'), OK],
    ['site cross-site', 'GET', site('cross-site'), NO_ORIGIN],
    ['nothing', 'GET', {}, NO_ORIGIN],
    ['only other sec-fetch headers', 'GET', { 'sec-fetch-dest': 'empty' }, NO_ORIGIN],
    ['external origin beside loopback referer', 'GET', { origin: EVIL, referer: URL_ }, EXTERNAL],
    ['external referer beside loopback origin', 'GET', { origin: LOCAL, referer: EVIL }, EXTERNAL],
    ['external origin, same-origin', 'GET', { origin: EVIL, ...site('same-origin') }, EXTERNAL],
    ['empty origin', 'GET', { origin: '', ...site('same-origin') }, EXTERNAL],
    ['ws origin', 'GET', { origin: 'ws://localhost', ...site('same-origin') }, EXTERNAL],
    ['unparsable referer', 'GET', { referer: 'garbage', ...site('same-origin') }, EXTERNAL],
    ['null referer', 'GET', { referer: 'null', ...site('same-origin') }, EXTERNAL],
    ['null origin, same-origin', 'GET', { origin: 'null', ...site('same-origin') }, OK],
    ['null origin, same-site', 'GET', { origin: 'null', ...site('same-site') }, OK],
    ['null origin, none', 'GET', { origin: 'null', ...site('none') }, OK],
    ['null origin, cross-site', 'GET', { origin: 'null', ...site('cross-site') }, NO_ORIGIN],
    ['null origin alone', 'GET', { origin: 'null' }, NO_ORIGIN],
    ['upgrade header', 'GET', { origin: LOCAL, upgrade: 'websocket' }, UPGRADE],
    ['empty upgrade header', 'GET', { origin: LOCAL, upgrade: '' }, UPGRADE],
    ['no host', 'GET', { origin: LOCAL, host: undefined }, TARGET],
    ['other host', 'GET', { origin: LOCAL, host: 'localhost:5174' }, TARGET],
    ['two hosts', 'GET', { origin: LOCAL, host: ['localhost:5173', 'localhost:5173'] }, TARGET],
    ['two origins', 'GET', { origin: [LOCAL, LOCAL] }, EXTERNAL],
    ['two referers', 'GET', { referer: [URL_, URL_] }, EXTERNAL],
    ['two sites', 'GET', { 'sec-fetch-site': ['none', 'none'] }, EXTERNAL],
    ['two modes on a navigation', 'GET', { ...NAV, 'sec-fetch-mode': ['navigate', 'navigate'] }, EXTERNAL],
    ['two dests', 'GET', { origin: LOCAL, 'sec-fetch-dest': ['empty', 'empty'] }, EXTERNAL],
    ['two sec-fetch-user', 'GET', { origin: LOCAL, 'sec-fetch-user': ['?1', '?1'] }, EXTERNAL],
  ])('%s', (_n, method, headers, want) => {
    expect(http(method, headers)).toEqual(want)
  })

  it.each<[string, string, Verdict]>([
    ['http://127.0.0.1:8080/', '127.0.0.1:8080', OK],
    ['http://[::1]:8080/', '[::1]:8080', OK],
    ['http://a.localhost/', 'a.localhost', OK],
    ['http://localhost:80/', 'localhost', OK],
    ['http://localhost/', 'localhost:80', TARGET],
    ['https://localhost/', 'localhost', TARGET],
    ['ws://localhost/', 'localhost', TARGET],
    ['/a', 'localhost', TARGET],
    ['http://user@localhost/', 'localhost', TARGET],
    ['http://:pw@localhost/', 'localhost', TARGET],
    ['http://localhost.evil.com/', 'localhost.evil.com', TARGET],
    ['http://127.0.0.1.evil.com/', '127.0.0.1.evil.com', TARGET],
    ['http://evil.com#localhost', 'evil.com', TARGET],
    ['http://evil.com/?localhost', 'evil.com', TARGET],
    ['http://169.254.169.254/', '169.254.169.254', TARGET],
    ['http://127.0.0.2/', '127.0.0.2', TARGET],
    ['http://0.0.0.0/', '0.0.0.0', TARGET],
  ])('target %s with Host %s', (url, host, want) => {
    expect(http('GET', { host, ...site('none') }, url)).toEqual(want)
  })
})

const HOST = 'Host: localhost:5173'
const UP = 'Upgrade: websocket'
const CONN = 'Connection: Upgrade'
const KEY = 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='
const VER = 'Sec-WebSocket-Version: 13'
const REST = [CONN, KEY, VER]
const ORIGIN = `Origin: ${LOCAL}`
const GET = 'GET /hmr?t=1 HTTP/1.1'
const hs = (lines: string[] = [HOST, UP, ORIGIN], first = GET, rest = REST) =>
  `${[first, ...rest, ...lines].join('\r\n')}\r\n\r\n`
const rest = (...lines: string[]) => hs(undefined, undefined, lines)
const ws = (bytes: string, target = 'localhost:5173') => judgeWebSocket(target, bytes)

describe('judgeWebSocket', () => {
  it.each<[string, string, Verdict]>([
    ['handshake', hs(), OK],
    ['mixed-case names and value', hs(['hOsT:localhost:5173', 'UPGRADE:  WebSocket\t', `oRiGiN: ${LOCAL}`]), OK],
    ['other headers, repeated', hs([HOST, UP, ORIGIN, 'X-A: 1', 'X-A: 2', 'Constructor: x', '__proto__: y']), OK],
    ['bytes after the head are ignored', `${hs()}Origin: ${EVIL}\r\n\r\n`, OK],
    ['TLS', '\x16\x03\x01\x02\x00', UPGRADE],
    ['empty', '', UPGRADE],
    ['unfinished head', hs([HOST, UP, ORIGIN, 'X-A: 1']).slice(0, -4), UPGRADE],
    ['POST', hs(undefined, 'POST / HTTP/1.1'), UPGRADE],
    ['HTTP/1.0', hs(undefined, 'GET / HTTP/1.0'), UPGRADE],
    ['absolute form', hs(undefined, `GET ${URL_} HTTP/1.1`), UPGRADE],
    ['space in path', hs(undefined, 'GET /a b HTTP/1.1'), UPGRADE],
    ['leading bytes', `x${hs()}`, UPGRADE],
    ['line without colon', hs([HOST, UP, ORIGIN, 'junk']), UPGRADE],
    ['space before colon', hs([HOST, UP, ORIGIN, 'X-A : 1']), UPGRADE],
    ['continuation line', hs([HOST, UP, ORIGIN, ' folded: 1']), UPGRADE],
    ['bare LF', hs([HOST, UP, ORIGIN, `X-A: 1\nOrigin: ${EVIL}`]), UPGRADE],
    ['bare CR', hs([HOST, UP, ORIGIN, `X-A: 1\rOrigin: ${EVIL}`]), UPGRADE],
    ['no Host', hs([UP, ORIGIN]), TARGET],
    ['other Host', hs(['Host: localhost:5174', UP, ORIGIN]), TARGET],
    ['two Hosts', hs([HOST, HOST, UP, ORIGIN]), TARGET],
    ['no Upgrade', hs([HOST, ORIGIN]), UPGRADE],
    ['other Upgrade', hs([HOST, 'Upgrade: h2c', ORIGIN]), UPGRADE],
    ['two Upgrades', hs([HOST, UP, UP, ORIGIN]), UPGRADE],
    ['Connection list', rest('Connection: keep-alive, upgrade', KEY, VER), OK],
    ['no Connection', rest(KEY, VER), UPGRADE],
    ['other Connection', rest('Connection: keep-alive, x-upgrade', KEY, VER), UPGRADE],
    ['no key', rest(CONN, VER), UPGRADE],
    ['bad key', rest(CONN, 'Sec-WebSocket-Key: abc', VER), UPGRADE],
    ['two keys', rest(CONN, KEY, KEY, VER), UPGRADE],
    ['no version', rest(CONN, KEY), UPGRADE],
    ['other version', rest(CONN, KEY, 'Sec-WebSocket-Version: 8'), UPGRADE],
    ['two versions', rest(CONN, KEY, VER, VER), UPGRADE],
    ['two Origins', hs([HOST, UP, ORIGIN, `origin: ${LOCAL}`]), EXTERNAL],
    ['two Referers', hs([HOST, UP, ORIGIN, `Referer: ${URL_}`, `Referer: ${URL_}`]), EXTERNAL],
    ['two Sec-Fetch-Site', hs([HOST, UP, ORIGIN, 'Sec-Fetch-Site: none', 'sec-fetch-site: none']), EXTERNAL],
    ['no Origin', hs([HOST, UP, `Referer: ${URL_}`, 'Sec-Fetch-Site: same-origin']), NO_ORIGIN],
    ['external Origin', hs([HOST, UP, `Origin: ${EVIL}`]), EXTERNAL],
    ['empty Origin', hs([HOST, UP, 'Origin:']), EXTERNAL],
    ...['same-origin', 'same-site', 'none', 'cross-site'].map((s): [string, string, Verdict] =>
      [`null Origin, ${s}`, hs([HOST, UP, 'Origin: null', `Sec-Fetch-Site: ${s}`]), EXTERNAL]),
  ])('%s', (_n, bytes, want) => {
    expect(ws(bytes)).toEqual(want)
  })

  it.each<[string, string, Verdict]>([
    ['127.0.0.1:81', '127.0.0.1:81', OK],
    ['[::1]:81', '[::1]:81', OK],
    ['a.localhost:81', 'a.localhost:81', OK],
    ['localhost:80', 'localhost', OK],
    ['localhost', 'localhost', TARGET],
    ['::1:81', '[::1]:81', TARGET],
    ['localhost:99999', 'localhost:99999', TARGET],
    ['user@localhost:81', 'localhost:81', TARGET],
    ['evil.com@localhost:81', 'localhost:81', TARGET],
    ['localhost:81/', 'localhost:81', TARGET],
    ['localhost:81/a', 'localhost:81', TARGET],
    [' localhost:81', 'localhost:81', TARGET],
    ['localhost:81\n', 'localhost:81', TARGET],
    ['%6cocalhost:81', 'localhost:81', TARGET],
    ['localhost.evil.com:81', 'localhost.evil.com:81', TARGET],
    ['169.254.169.254:80', '169.254.169.254', TARGET],
    ['127.0.0.2:81', '127.0.0.2:81', TARGET],
    ['0.0.0.0:81', '0.0.0.0:81', TARGET],
  ])('target %j with Host %s', (target, host, want) => {
    expect(ws(hs([`Host: ${host}`, UP, ORIGIN]), target)).toEqual(want)
  })
})
