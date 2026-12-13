import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

// Local app API design §5: the token blocks web pages that can reach 127.0.0.1 but cannot
// set an Authorization header; the Host check blocks DNS rebinding; writes also check Origin.

export const SESSION_COOKIE = 'contribbot_session'

export function secret(): string {
  return randomBytes(32).toString('base64url')
}

function same(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function allowedHosts(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`]
}

export function hostAllowed(request: IncomingMessage, port: number): boolean {
  const host = request.headers.host?.toLowerCase()
  return host !== undefined && allowedHosts(port).includes(host)
}

/** Writes accept no Origin (non-browser clients) or this server's own origin. */
export function originAllowed(request: IncomingMessage, port: number): boolean {
  const origin = request.headers.origin
  if (origin === undefined) return true
  return allowedHosts(port).some(host => origin.toLowerCase() === `http://${host}`)
}

function cookie(request: IncomingMessage, name: string): string | null {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return null
}

export class Credentials {
  readonly token = secret()
  private readonly session = secret()
  private loginCode: string | null = secret()

  /** The one-time code printed in the login URL; null once it has been exchanged. */
  get code(): string | null {
    return this.loginCode
  }

  /** Exchanges the one-time login code for the session cookie value. */
  redeem(code: string): string | null {
    if (this.loginCode === null || !same(code, this.loginCode)) return null
    this.loginCode = null
    return this.session
  }

  sessionCookie(): string {
    return `${SESSION_COOKIE}=${this.session}; HttpOnly; SameSite=Strict; Path=/`
  }

  authorized(request: IncomingMessage): boolean {
    const header = request.headers.authorization
    if (header?.startsWith('Bearer ') && same(header.slice('Bearer '.length).trim(), this.token)) return true
    const value = cookie(request, SESSION_COOKIE)
    return value !== null && same(value, this.session)
  }
}
