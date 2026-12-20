import type { InlineKeyboard } from "grammy";
import type { CloudOrderRecord, CloudServerRecord } from "../models/Cloud.js";
import type { Reachability } from "./rules.js";
import type { CloudProvider, CloudProviderName } from "./types.js";

/** noAnswer: the connection timed out. A refused connection or failed login is not that: the address works and the server is still starting. */
export interface SshProblem { text: string; noAnswer: boolean }

export interface WindowsInstallJob {
  server: CloudServerRecord;
  order: CloudOrderRecord;
  ip: string;
  rootPassword: string;
  windowsPassword: string;
  /** Must be awaited before waiting for RDP; after this the installer may never run again. */
  onReboot(): Promise<void>;
  /** Installer step names, for progress only. */
  onStep(step: string): void;
}

/** Everything that touches the outside world, so the money and lifecycle rules can be tested without it. */
export interface CloudDeps {
  now(): Date;
  sleep(ms: number): Promise<void>;
  createProvider(name: CloudProviderName, token: string): CloudProvider;
  probe(ip: string, family: "linux" | "windows"): Promise<Reachability>;
  /** Null when the login works, otherwise why it does not. */
  sshProblem(ip: string, password: string): Promise<SshProblem | null>;
  /** True while the Windows installer itself is running on the server, proven by its log page. */
  installerOnline(ip: string): Promise<boolean>;
  installWindows(job: WindowsInstallJob): Promise<void>;
  notify(telegramId: string, html: string, keyboard?: InlineKeyboard): Promise<void>;
  /** Edits the given message, or sends a new one when there is none. Returns the id of the message now showing the text. */
  showProgress(telegramId: string, messageId: number | null, html: string): Promise<number | null>;
  /** Public channel post; must never contain the IP or login. */
  postTestimonial(order: CloudOrderRecord): Promise<void>;
  notifyAdmins(html: string, keyboard?: InlineKeyboard): Promise<void>;
  enqueueProvision(serverId: string): Promise<void>;
  enqueueClaim(claimId: string): Promise<void>;
}
