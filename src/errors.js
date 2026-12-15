'use strict';

class ChallengeError extends Error {
  constructor(msg, verifyUrl = null, meta = null) {
    super(msg);
    this.verifyUrl = verifyUrl;
    this.meta = meta;
  }
}

class RateLimitError extends Error {
  constructor(msg, retryAfterMs = 15000) {
    super(msg);
    this.retryAfterMs = retryAfterMs;
  }
}

class SessionError extends Error {}
class SignatureError extends Error {}
class FatalError extends Error {}

function errText(e) {
  const cause = e && e.cause ? ` (${e.cause.code || e.cause.message})` : '';
  return `${(e && e.message) || String(e)}${cause}`;
}

module.exports = {
  ChallengeError,
  RateLimitError,
  SessionError,
  SignatureError,
  FatalError,
  errText,
};
