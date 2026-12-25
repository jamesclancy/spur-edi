import type {
  MailboxConnect,
  MailboxConnectOptions,
  MailboxSession,
} from '../src/local/twins/mailbox.ts';
import type { MailpitClient, MailpitClientOptions } from '../src/local/twins/smtp.ts';

/** An in-memory GreenMail: mailboxes of raw messages per user, and every connection's options. */
export class MemoryGreenMail {
  readonly boxes = new Map<string, Buffer[]>();
  readonly connections: MailboxConnectOptions[] = [];
  /** Makes the next connection fail with this error. */
  failNext: unknown;

  readonly users: Record<string, string>;

  constructor(users: Record<string, string> = { spur: 'mail-pass' }) {
    this.users = users;
    for (const user of Object.keys(users)) this.boxes.set(`${user}/INBOX`, []);
  }

  box(user: string, mailbox = 'INBOX'): Buffer[] | undefined {
    return this.boxes.get(`${user}/${mailbox}`);
  }

  readonly connect: MailboxConnect = async (options) => {
    this.connections.push(options);
    if (this.failNext !== undefined) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
    if (this.users[options.user] !== options.pass) {
      throw Object.assign(new Error('Authentication failed'), { authenticationFailed: true });
    }
    const key = (mailbox: string) => `${options.user}/${mailbox}`;
    const session: MailboxSession = {
      count: async (mailbox) => this.boxes.get(key(mailbox))?.length ?? false,
      create: async (mailbox) => {
        this.boxes.set(key(mailbox), []);
      },
      append: async (mailbox, raw) => {
        const box = this.boxes.get(key(mailbox));
        if (box === undefined) throw new Error('no such mailbox');
        box.push(raw);
      },
      clear: async (mailbox) => {
        this.boxes.get(key(mailbox))?.splice(0);
      },
      close: async () => {},
    };
    return session;
  };
}

export interface StoredMail {
  id: string;
  to: string[];
  created: string;
  attachments: { fileName: string; bytes: string }[];
}

/** An in-memory Mailpit API: its messages, and the options each client was made with. */
export class MemoryMailpit {
  readonly messages: StoredMail[] = [];
  readonly clients: MailpitClientOptions[] = [];
  readonly deletes: string[][] = [];
  failing = false;
  private next = 0;

  send(to: string[], attachments: [string, string][]): string {
    const id = `m${++this.next}`;
    this.messages.push({
      id,
      to,
      created: `2026-12-24T10:00:${String(this.next).padStart(2, '0')}Z`,
      attachments: attachments.map(([fileName, bytes]) => ({ fileName, bytes })),
    });
    return id;
  }

  readonly client = (options: MailpitClientOptions): MailpitClient => {
    this.clients.push(options);
    const find = (id: string) => {
      const m = this.messages.find((x) => x.id === id);
      if (m === undefined || this.failing) throw new Error('status 404 for m@x.example');
      return m;
    };
    return {
      search: async (address) => {
        if (this.failing) throw new Error(`status 500 for ${address}`);
        // Mailpit's `to:` also matches Cc; the newest come first.
        return this.messages
          .filter((m) => m.to.some((t) => t.toLowerCase().includes(address)))
          .map((m) => ({ id: m.id, to: m.to, created: m.created }))
          .reverse();
      },
      attachments: async (id) =>
        find(id).attachments.map((a, i) => ({ partId: String(i + 2), fileName: a.fileName })),
      part: async (id, partId) => {
        const a = find(id).attachments[Number(partId) - 2];
        if (a === undefined) throw new Error('no part');
        return Buffer.from(a.bytes);
      },
      delete: async (ids) => {
        this.deletes.push([...ids]);
        for (const id of ids) {
          const i = this.messages.findIndex((m) => m.id === id);
          if (i >= 0) this.messages.splice(i, 1);
        }
      },
    };
  };
}
