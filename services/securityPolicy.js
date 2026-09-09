const CONTENT_SECURITY_POLICY = [
  "default-src 'self' http://localhost:11434 https://api.openai.com",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self' http://127.0.0.1:* https://api.openai.com",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");

const META_CONTENT_SECURITY_POLICY = CONTENT_SECURITY_POLICY
  .split("; ")
  .filter(directive => !directive.startsWith("frame-ancestors"))
  .join("; ");

module.exports = {
  CONTENT_SECURITY_POLICY,
  META_CONTENT_SECURITY_POLICY,
};
