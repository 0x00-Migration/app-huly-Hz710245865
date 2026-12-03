'use strict'
// Force Node HTTP/net servers in Huly child processes to bind 127.0.0.1.
// The Dopame app backend's own listen() is rewritten to AF_UNIX by acdev;
// this preload applies only to the child services we start with `node -r`.

const net = require('node:net')
const http = require('node:http')
const https = require('node:https')

function rewriteArgs(args) {
  if (args.length === 0) return args
  const first = args[0]
  if (first && typeof first === 'object' && !Array.isArray(first) && !(first instanceof net.Server)) {
    const host = first.host ?? first.hostname
    if (!host || host === '0.0.0.0' || host === '::' || host === '::0') {
      return [{ ...first, host: '127.0.0.1' }, ...args.slice(1)]
    }
    return args
  }
  if (typeof first === 'number' || typeof first === 'string') {
    // listen(port), listen(port, cb), listen(port, host, ...), listen(path) for unix
    if (typeof first === 'string' && first.includes('/')) return args // unix path
    const second = args[1]
    if (typeof second === 'string') {
      if (second === '0.0.0.0' || second === '::' || second === '::0' || second === '') {
        return [args[0], '127.0.0.1', ...args.slice(2)]
      }
      return args
    }
    // listen(port) or listen(port, cb) or listen(port, backlog, cb)
    return [args[0], '127.0.0.1', ...args.slice(1)]
  }
  return args
}

function wrap(proto, name) {
  const orig = proto[name]
  if (typeof orig !== 'function' || orig.__hulyLocalhost) return
  function wrapped(...args) {
    return orig.apply(this, rewriteArgs(args))
  }
  wrapped.__hulyLocalhost = true
  proto[name] = wrapped
}

wrap(net.Server.prototype, 'listen')
wrap(http.Server.prototype, 'listen')
wrap(https.Server.prototype, 'listen')
