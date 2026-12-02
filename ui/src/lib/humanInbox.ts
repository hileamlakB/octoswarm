import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { unreadHumanMessages, type HumanMessage } from "../../../src/human/messages";
import { fetchHumanInbox, postHumanAck } from "./api";
import { freshUnread, notificationText } from "./humanMessages";

export interface HumanInbox {
  /** Short reason messages cannot be marked read from this view; absent when they can. */
  disabled?: string;
  /** Ids acked but not recorded in the log yet; they count as read. */
  pending: ReadonlySet<string>;
  unread: number;
  ack: (ids: readonly string[] | "all") => Promise<void>;
}

const POLL_MS = 1500;

export function useHumanInbox(runId: string | undefined, token: string | undefined, disabled: string | undefined, messages: readonly HumanMessage[], version: string): HumanInbox {
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const refresh = useCallback(async () => {
    if (!runId) return;
    try {
      setPending(new Set((await fetchHumanInbox(runId)).pendingAcks));
    } catch {
      setPending(new Set());
    }
  }, [runId]);

  useEffect(() => {
    setPending(new Set());
    void refresh();
  }, [refresh]);

  // Acks leave the run's inbox once the orchestrator records them; poll until they have.
  const waiting = useMemo(() => [...pending].filter((id) => !messages.find((message) => message.id === id)?.readAt).length, [pending, version]);
  useEffect(() => {
    if (waiting === 0) return undefined;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, refresh]);

  const ack = useCallback(
    async (ids: readonly string[] | "all") => {
      if (!runId || !token) throw new Error("This tracker cannot mark messages read.");
      const result = await postHumanAck(runId, token, ids);
      setPending((current) => new Set([...current, ...result.messageIds]));
    },
    [runId, token],
  );

  const unread = useMemo(() => unreadHumanMessages(messages, pending).length, [version, pending]);
  return { disabled: disabled ?? (token ? undefined : "Read-only"), pending, unread, ack };
}

export type NotifyPermission = NotificationPermission | "unsupported";

const ASKED_KEY = "octoswarm.notifications.asked";

function supported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

/**
 * Desktop notifications for messages that arrive while the page is open. Permission is asked once,
 * on the first visit (browsers that only ask after a click get the Inbox's button instead). Messages
 * already there when the run loads never notify.
 */
export function useDesktopNotifications(
  messages: readonly HumanMessage[],
  version: string,
  options: { runKey: string | undefined; ready: boolean; enabled: boolean; runTitle: string; pending: ReadonlySet<string>; onOpen: () => void },
): { permission: NotifyPermission; request: () => void } {
  const [permission, setPermission] = useState<NotifyPermission>(() => (supported() ? Notification.permission : "unsupported"));
  const seen = useRef<Set<string> | undefined>(undefined);
  const onOpen = useRef(options.onOpen);
  onOpen.current = options.onOpen;

  const request = useCallback(() => {
    if (!supported()) return;
    void Notification.requestPermission().then(setPermission, () => undefined);
  }, []);

  useEffect(() => {
    if (!supported() || Notification.permission !== "default") return;
    try {
      if (localStorage.getItem(ASKED_KEY)) return;
      localStorage.setItem(ASKED_KEY, new Date().toISOString());
    } catch {
      return;
    }
    request();
  }, [request]);

  useEffect(() => {
    seen.current = undefined;
  }, [options.runKey]);

  useEffect(() => {
    if (!options.ready) return;
    if (!seen.current) {
      seen.current = new Set(messages.map((message) => message.id));
      return;
    }
    const fresh = freshUnread(messages, seen.current, options.pending);
    if (fresh.length === 0 || !options.enabled || !supported() || Notification.permission !== "granted") return;
    const text = notificationText(fresh, options.runTitle);
    try {
      const notification = new Notification(text.title, { body: text.body, tag: `${options.runKey ?? ""}:${text.tag}` });
      notification.onclick = () => {
        window.focus();
        onOpen.current();
        notification.close();
      };
    } catch {
      // Some browsers only show notifications from a service worker; the badge still shows.
    }
  }, [version, options.ready]);

  return { permission, request };
}
