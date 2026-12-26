// SPDX-License-Identifier: AGPL-3.0-only
// What an approval is about, for the card in a chat and for the page "Needs you".
import type { Approval } from "../api.ts";

interface Email {
  from?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  attachments?: string[];
}

function Line({ label, value, strong }: { label: string; value?: string | string[]; strong?: boolean }) {
  const text = Array.isArray(value) ? value.join(", ") : value;
  if (!text) return null;
  return (
    <div className="small ap-line">
      <span className="muted">{label}:</span> {strong ? <b>{text}</b> : text}
    </div>
  );
}

/** The email with everybody who gets it and its full text, or the event, issue and so on. Null: there is nothing to show in words. */
export function ApprovalWords({ detail: d }: { detail: any }) {
  const mail = d?.emailPreview as Email | undefined;
  const fields = (d?.words?.fields ?? []) as { label: string; value: string }[];
  const note = d?.words?.note as string | undefined;
  if (!mail && !fields.length && !note) return null;
  return (
    <div className="ap-words">
      {mail && (
        <>
          <Line label="From" value={mail.from} />
          <Line label="To" value={mail.to?.length ? mail.to : "nobody yet"} />
          <Line label="Cc" value={mail.cc} />
          <Line label="Bcc" value={mail.bcc} />
          <Line label="Subject" value={mail.subject || "(no subject)"} strong />
          <Line label="Attachments" value={mail.attachments} />
          {mail.body && <div className="email-ap-body">{mail.body}</div>}
        </>
      )}
      {!mail && <Line label="Account" value={d?.words?.account} />}
      {fields.map((f) =>
        f.label === "Text" || f.value.includes("\n") || f.value.length > 160 ? (
          <div key={f.label} className="small ap-line">
            <span className="muted">{f.label}:</span>
            <div className="email-ap-body">{f.value}</div>
          </div>
        ) : (
          <Line key={f.label} label={f.label} value={f.value} />
        ),
      )}
      {note && <div className="small muted">{note}</div>}
    </div>
  );
}

/** A personal account speaks for its owner, so only the owner can say yes. */
export const canApprove = (ap: Pick<Approval, "detail"> | undefined, me: string): boolean => !ap?.detail?.onlyUser || ap.detail.onlyUser === me;
