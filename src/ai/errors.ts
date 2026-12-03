/**
 * Failures of a Claude turn that don't come from the Anthropic SDK's own error classes (those are handled where they
 * are thrown): what kind they are decides what the person is told, whether a fallback provider may try, and whether
 * the admin needs to act.
 */
export type AiErrorKind =
  | "auth" // the credential was refused, or isn't the API key (never a subscription sign-in)
  | "quota" // out of credit / billing problem
  | "rate_limit" // too many requests, or Anthropic overloaded
  | "bad_request" // something in the conversation was rejected
  | "timeout" // the turn took longer than FRIDAY_AI_TIMEOUT_SECONDS
  | "crash" // the provider's process ended without an answer
  | "unavailable" // the provider couldn't start at all (not installed, misconfigured)
  | "server"; // Anthropic's side failed

export class AiError extends Error {
  constructor(
    readonly kind: AiErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(redact(message), options);
    this.name = "AiError";
  }
}

/** What the person who wrote is told. Admin hints name the setting to check, never its value. */
export function aiErrorReply(err: AiError): string {
  switch (err.kind) {
    case "auth":
      return "My Claude API key isn't working. (Admin: check ANTHROPIC_API_KEY in .env.)";
    case "quota":
      return "My Claude credit has run out. (Admin: check billing at console.anthropic.com.)";
    case "rate_limit":
      return "I'm getting too many requests right now. Try again in a minute.";
    case "bad_request":
      return "Something in that message tripped me up (maybe a file that's too large or unsupported). Try again, or send /reset to start fresh.";
    case "timeout":
      return "That took too long, so I stopped. Try again, or ask for something smaller.";
    case "crash":
    case "unavailable":
    case "server":
      return "Claude is having trouble right now. Try again in a moment.";
  }
}

/** Kinds where trying the same thing again soon can work; the others need the admin or a different message. */
export function isTransient(err: AiError): boolean {
  return err.kind === "crash" || err.kind === "timeout" || err.kind === "server" || err.kind === "rate_limit";
}

const SECRET = /\b(sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{20,})/g;

/**
 * Takes credentials out of text bound for the logs: Anthropic-style keys, and the configured key itself in case it
 * looks like nothing else.
 */
export function redact(text: string): string {
  let out = text.replace(SECRET, "[redacted]");
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    const value = process.env[name];
    if (value && value.length >= 8) out = out.split(value).join("[redacted]");
  }
  return out;
}
