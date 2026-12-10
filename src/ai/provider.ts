import type { Conversation } from "../agent.js";
import type { Session } from "../session.js";

export type ProviderName = "anthropic-api" | "claude-agent-sdk";

/**
 * Something that can run one Claude turn of a conversation. agent.ts's converse() owns everything around it: loading
 * and saving the session, one turn per conversation at a time, the fallback, and telling people about failures.
 */
export interface AiProvider {
  readonly name: ProviderName;
  /**
   * Answers the user message at the end of `session.messages`, running tools through `conv` and saying the reply with
   * `conv.say`. Appends what the conversation gained to `session` (and sets its token count). Returns false when Claude
   * refused. Throws on failure; the caller then keeps the stored session as it was, or, when the turn had already said or
   * done something, saves the message with a note of what was done in place of the answer.
   */
  runTurn(session: Session, conv: Conversation): Promise<boolean>;
  /** Problems that stop this provider from working, found without calling Claude (startup and health checks). */
  check(): string[];
  /** Stops turns in progress (shutdown). */
  shutdown?(): Promise<void>;
}

/** At most `size` holders at once; the rest wait in order. */
export class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly size: number) {}

  get running(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiting.length;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= this.size) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next(); // the slot passes straight on
      else this.active--;
    }
  }
}

/** Runs work for one key at a time, in arrival order; different keys run side by side. */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(work, work);
    const tail = result.catch(() => {});
    this.tails.set(key, tail);
    void tail.then(() => this.tails.get(key) === tail && this.tails.delete(key));
    return result;
  }

  get busy(): number {
    return this.tails.size;
  }
}
