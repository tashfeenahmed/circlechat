// SPDX-License-Identifier: AGPL-3.0-only
// Tasks board with priority marks, comment counts and a task detail panel.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as RKE } from "react";
import { api, type Agent, type Task, type TaskComment, type TaskPriority } from "../api.ts";
import { useBus, useStore } from "../store.tsx";
import { AgentAv, Empty, Icon, PriorityMark, UserAv, WorkingMark, dayLabel, personName } from "../ui/ui.tsx";
import { Markdown } from "../ui/Markdown.tsx";
import { MentionPopover, TaskBox, chatTitle, detectMentionQuery, filterMentionAgents, mentionAria, type MentionQuery } from "./Chats.tsx";

const COLUMNS: [string, Task["status"][]][] = [
  ["Needs you", ["needs_you"]],
  ["In progress", ["working", "checking"]],
  ["To do", ["todo"]],
  ["Done", ["done"]],
];

const PRIO_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3, "": 4 };
/** Most urgent first, then newest first. The steps of one plan stay together, in the plan's order. */
const sortTasks = (list: Task[]) => {
  const planAt = new Map<string, number>();
  for (const t of list) if (t.planId) planAt.set(t.planId, Math.min(t.createdAt, planAt.get(t.planId) ?? Infinity));
  const at = (t: Task) => planAt.get(t.planId) ?? t.createdAt;
  return list.slice().sort((a, b) => {
    const pa = PRIO_RANK[a.priority ?? ""] ?? 4;
    const pb = PRIO_RANK[b.priority ?? ""] ?? 4;
    if (pa !== pb) return pa - pb;
    return at(b) - at(a) || a.planId.localeCompare(b.planId) || a.createdAt - b.createdAt;
  });
};

export function TasksScreen({ chatId, taskId }: { chatId?: string; taskId?: string }) {
  const { chats, agent, user, go, fail } = useStore();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState("");
  const [newChatId, setNewChatId] = useState(chatId ?? "");
  const [assignee, setAssignee] = useState("");
  const [priority, setPriority] = useState<TaskPriority>("");

  useEffect(() => {
    if (chatId) setNewChatId(chatId);
    else if (!newChatId && chats.length) setNewChatId(chats[0].id);
  }, [chatId, chats, newChatId]);

  useEffect(() => {
    api
      .get("/api/tasks")
      .then((r) => setTasks(r.tasks))
      .catch(fail);
  }, [fail]);

  useBus((e) => {
    if (e.type === "task_deleted") setTasks((l) => l.filter((t) => t.id !== e.taskId));
    if (e.type === "task") {
      setTasks((l) => (l.some((t) => t.id === e.task.id) ? l.map((t) => (t.id === e.task.id ? e.task : t)) : [...l, e.task]));
    }
  });

  const shown = useMemo(() => (chatId ? tasks.filter((t) => t.chatId === chatId) : tasks), [tasks, chatId]);
  const targetChat = chats.find((c) => c.id === (chatId || newChatId)) ?? chats[0];

  const openTask = (t: Task) => {
    const base = chatId ? `/tasks/${chatId}` : "/tasks";
    go(`${base}?task=${t.id}`);
  };
  const closeTask = useCallback(() => {
    go(chatId ? `/tasks/${chatId}` : "/tasks");
  }, [chatId, go]);

  const setStatus = (t: Task, status: Task["status"]) => api.patch(`/api/tasks/${t.id}`, { status }).catch(fail);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const cid = chatId || newChatId || chats[0]?.id;
    if (!title.trim() || !cid) return;
    const [type, id] = assignee ? assignee.split(":") : ["", ""];
    try {
      const r = await api.post("/api/tasks", { chatId: cid, title: title.trim(), assigneeType: type, assigneeId: id, priority });
      setTitle("");
      setPriority("");
      setAdding(false);
      if (r.task) {
        setTasks((l) => (l.some((x) => x.id === r.task.id) ? l : [...l, r.task]));
        openTask(r.task);
      }
    } catch (x) {
      fail(x);
    }
  };

  return (
    <div className={"main solo" + (taskId ? " task-drawer" : "")}>
      <div className="convo pane board-pane">
        <div className="board-wrap">
          <div className="row board-head">
            <h2 className="h2">Tasks</h2>
            <button className="btn primary sm" style={{ marginLeft: "auto" }} onClick={() => setAdding((v) => !v)} disabled={!chats.length}>
              <Icon n={adding ? "x" : "plus"} size="sm" />
              {adding ? "Close" : "Add a task"}
            </button>
          </div>

          {chats.length > 1 && (
            <div className="filters board-chats" role="tablist" aria-label="Filter by chat">
              <span className={!chatId ? "on" : ""} onClick={() => go("/tasks")}>
                All chats
              </span>
              {chats.map((ch) => (
                <span key={ch.id} className={chatId === ch.id ? "on" : ""} onClick={() => go(`/tasks/${ch.id}`)}>
                  {chatTitle(ch, agent)}
                </span>
              ))}
            </div>
          )}

          {adding && targetChat && (
            <form onSubmit={add} className="board-add">
              <input
                className="input sm grow"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Task title"
                aria-label="New task title"
                autoFocus
              />
              {!chatId && (
                <select className="input sm" style={{ width: 150 }} value={targetChat.id} onChange={(e) => setNewChatId(e.target.value)} aria-label="Chat">
                  {chats.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      {chatTitle(ch, agent)}
                    </option>
                  ))}
                </select>
              )}
              <select className="input sm" style={{ width: 140 }} value={assignee} onChange={(e) => setAssignee(e.target.value)} aria-label="Assignee">
                <option value="">Anyone</option>
                {targetChat.members.map((m) => (
                  <option key={m.type + m.id} value={`${m.type}:${m.id}`}>
                    {m.type === "agent" ? agent(m.id)?.name : user(m.id)?.name}
                  </option>
                ))}
              </select>
              <select className="input sm" style={{ width: 120 }} value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)} aria-label="Priority">
                <option value="">No priority</option>
                <option value="urgent">Urgent</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
              <button className="btn primary sm" disabled={!title.trim()}>
                Add
              </button>
            </form>
          )}

          {shown.length === 0 ? (
            <div style={{ marginTop: 24 }}>
              <Empty icon="board">No tasks yet. Add one above, or ask an agent to make a plan.</Empty>
            </div>
          ) : (
            <div className="board-cols">
              {COLUMNS.map(([label, statuses]) => {
                const list = sortTasks(shown.filter((t) => statuses.includes(t.status)));
                return (
                  <section key={label} className="board-col" aria-label={label}>
                    <h3 className="board-col-h">{label}</h3>
                    <div className="board-cards">
                      {list.length === 0 && <div className="board-col-empty small muted">Nothing here</div>}
                      {list.map((t) => {
                        const ch = chats.find((x) => x.id === t.chatId);
                        const on = t.id === taskId;
                        return (
                          <div
                            key={t.id}
                            className={"task-card" + (on ? " on" : "")}
                            role="button"
                            tabIndex={0}
                            onClick={() => openTask(t)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                openTask(t);
                              }
                            }}
                          >
                            <div className="task-card-top">
                              <TaskBox t={t} onToggle={() => setStatus(t, t.status === "done" ? "todo" : "done")} />
                              <span className={"task-card-title" + (t.status === "done" ? " done-t" : "")}>{t.title}</span>
                            </div>
                            <div className="task-card-meta">
                              <PriorityMark priority={t.priority} />
                              {(t.commentCount ?? 0) > 0 && (
                                <span className="task-cm-count" aria-label={`${t.commentCount} comments`} title={`${t.commentCount} comments`}>
                                  <Icon n="chat" size="sm" />
                                  {t.commentCount}
                                </span>
                              )}
                              {t.status === "checking" && <span className="status working">Checking</span>}
                              {!chatId && ch && <span className="small muted ellip">{chatTitle(ch, agent)}</span>}
                              <span className="task-card-who">
                                {t.assigneeType === "agent" && <WorkingMark a={agent(t.assigneeId)} chatId={t.chatId} done={t.status === "done"} />}
                                {t.assigneeType === "agent" && <AgentAv a={agent(t.assigneeId)} size={24} dot={false} />}
                                {t.assigneeType === "user" && <UserAv u={user(t.assigneeId)} size={24} />}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {taskId && <TaskDetailPanel key={taskId} taskId={taskId} onClose={closeTask} />}
    </div>
  );
}

// ---------------------------------------------------------------- task detail side panel
function TaskDetailPanel({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const { chats, agent, user, me, isAdmin, go, fail, toast } = useStore();
  const [task, setTask] = useState<Task | null>(null);
  const [comments, setComments] = useState<TaskComment[]>([]);
  const [err, setErr] = useState("");
  const [titleDraft, setTitleDraft] = useState("");
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState("");
  const [savingDesc, setSavingDesc] = useState(false);

  // comment composer state
  const [commentText, setCommentText] = useState("");
  const [sendingComment, setSendingComment] = useState(false);
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [sel, setSel] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(() => {
    setErr("");
    api
      .get<{ task: Task; comments: TaskComment[] }>(`/api/tasks/${taskId}`)
      .then((r) => {
        setTask(r.task);
        setTitleDraft(r.task.title);
        setDescDraft(r.task.description ?? "");
        setComments(r.comments);
      })
      .catch((e) => setErr((e as Error).message));
  }, [taskId]);

  useEffect(() => {
    setEditingDesc(false);
    setCommentText("");
    setMention(null);
    load();
  }, [load]);

  useBus((e) => {
    if (e.type === "task_deleted" && e.taskId === taskId) onClose();
    if (e.type === "task" && e.task.id === taskId) {
      setTask(e.task);
      setTitleDraft((cur) => (document.activeElement?.id === "task-title-input" ? cur : e.task.title));
    }
    if (e.type === "task_comment" && e.taskId === taskId) {
      if (e.deleted && e.commentId) {
        setComments((l) => l.filter((x) => x.id !== e.commentId));
      } else if (e.comment) {
        const cm = e.comment;
        setComments((l) => (l.some((x) => x.id === cm.id) ? l : [...l, cm]));
      }
    }
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (mention) return;
      if (editingDesc) {
        setEditingDesc(false);
        setDescDraft(task?.description ?? "");
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, editingDesc, mention, task?.description]);

  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = Math.min(el.scrollHeight, 140) + "px";
  }, [commentText]);

  const chat = chats.find((c) => c.id === task?.chatId);
  const chatAgents = useMemo(() => {
    const list = (chat?.members ?? []).filter((m) => m.type === "agent").map((m) => agent(m.id)).filter(Boolean) as Agent[];
    if (task?.assigneeType === "agent" && task.assigneeId) {
      list.sort((a, b) => (a.id === task.assigneeId ? -1 : b.id === task.assigneeId ? 1 : 0));
    }
    return list;
  }, [chat?.members, agent, task?.assigneeType, task?.assigneeId]);

  const matches = useMemo(() => (mention ? filterMentionAgents(chatAgents, mention.q, false) : []), [mention, chatAgents]);

  const patchTask = async (patch: Partial<Task>) => {
    if (!task) return;
    try {
      const r = await api.patch<{ task: Task }>(`/api/tasks/${task.id}`, patch);
      setTask(r.task);
    } catch (e) {
      fail(e);
    }
  };

  const removeTask = async () => {
    if (!task || !confirm(`Delete "${task.title}"?`)) return;
    try {
      await api.del(`/api/tasks/${task.id}`);
      onClose();
    } catch (e) {
      fail(e);
    }
  };

  const commitTitle = () => {
    if (!task) return;
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      setTitleDraft(task.title);
      return;
    }
    if (trimmed !== task.title) void patchTask({ title: trimmed });
  };

  const saveDesc = async () => {
    if (!task || savingDesc) return;
    setSavingDesc(true);
    try {
      const r = await api.patch<{ task: Task }>(`/api/tasks/${task.id}`, { description: descDraft });
      setTask(r.task);
      setEditingDesc(false);
    } catch (e) {
      fail(e);
    } finally {
      setSavingDesc(false);
    }
  };

  const detect = (value: string, caret: number) => {
    const m = detectMentionQuery(value, caret);
    setMention(m);
    if (m) setSel(0);
  };

  const pickMention = (a: Agent | "all") => {
    if (!mention) return;
    const el = ta.current!;
    const caret = el.selectionStart;
    const h = a === "all" ? "all" : a.handle;
    const next = commentText.slice(0, mention.start) + "@" + h + " " + commentText.slice(caret);
    setCommentText(next);
    setMention(null);
    requestAnimationFrame(() => {
      const pos = mention.start + h.length + 2;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  const sendComment = async () => {
    if (!task || !commentText.trim() || sendingComment) return;
    setSendingComment(true);
    try {
      const r = await api.post<{ comment: TaskComment; task: Task }>(`/api/tasks/${task.id}/comments`, { body: commentText.trim() });
      setComments((l) => (l.some((x) => x.id === r.comment.id) ? l : [...l, r.comment]));
      setTask(r.task);
      setCommentText("");
      setMention(null);
    } catch (e) {
      fail(e);
    } finally {
      setSendingComment(false);
      ta.current?.focus();
    }
  };

  const deleteComment = async (cid: string) => {
    if (!task) return;
    try {
      const r = await api.del<{ ok: boolean; task: Task }>(`/api/tasks/${task.id}/comments/${cid}`);
      setComments((l) => l.filter((x) => x.id !== cid));
      setTask(r.task);
      toast("Comment deleted");
    } catch (e) {
      fail(e);
    }
  };

  const onCommentKey = (e: RKE<HTMLTextAreaElement>) => {
    if (mention && (matches.length > 0 || e.key === "Escape")) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSel((s) => (s + 1) % matches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSel((s) => (s - 1 + matches.length) % matches.length);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && matches[sel]) {
        e.preventDefault();
        pickMention(matches[sel]);
        return;
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        setMention(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void sendComment();
    }
  };

  if (err) {
    return (
      <aside className="task-detail" aria-label="Task details">
        <div className="task-detail-head">
          <button className="btn icon ghost" style={{ marginLeft: "auto" }} aria-label="Close" onClick={onClose}>
            <Icon n="x" />
          </button>
        </div>
        <Empty icon="alert">{err}</Empty>
      </aside>
    );
  }

  if (!task) {
    return <aside className="task-detail" aria-label="Task details" />;
  }

  const assigneeVal = task.assigneeType && task.assigneeId ? `${task.assigneeType}:${task.assigneeId}` : "";

  return (
    <aside className="task-detail" aria-label="Task details">
      <div className="task-detail-head">
        <a
          className="btn sm soft"
          href={`/chats/${task.chatId}`}
          style={{ textDecoration: "none" }}
          onClick={(e) => {
            e.preventDefault();
            go(`/chats/${task.chatId}`);
          }}
        >
          <Icon n="chat" size="sm" />
          Open chat
        </a>
        <button className="btn icon ghost danger" style={{ marginLeft: "auto" }} aria-label="Delete task" title="Delete task" onClick={() => void removeTask()}>
          <Icon n="trash" />
        </button>
        <button className="btn icon ghost task-detail-close" aria-label="Close" onClick={onClose}>
          <Icon n="x" />
        </button>
      </div>

      <div className="task-detail-body">
        <input
          id="task-title-input"
          className="task-title-edit"
          value={titleDraft}
          maxLength={500}
          aria-label="Task title"
          onChange={(e) => setTitleDraft(e.target.value)}
          onBlur={commitTitle}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.currentTarget.blur();
            }
          }}
        />

        <div className="task-fields">
          <div>
            <label className="label" htmlFor="td-status">Status</label>
            <select
              id="td-status"
              className="input sm"
              value={task.status}
              onChange={(e) => patchTask({ status: e.target.value as Task["status"] })}
            >
              <option value="todo">To do</option>
              <option value="working">In progress</option>
              <option value="checking">Checking</option>
              <option value="needs_you">Needs you</option>
              <option value="done">Done</option>
            </select>
          </div>
          <div>
            <label className="label" htmlFor="td-prio">Priority</label>
            <select
              id="td-prio"
              className="input sm"
              value={task.priority ?? ""}
              onChange={(e) => patchTask({ priority: e.target.value as TaskPriority })}
            >
              <option value="">None</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="urgent">Urgent</option>
            </select>
          </div>
          <div className="task-field-who">
            <label className="label" htmlFor="td-who">Assignee</label>
            <select
              id="td-who"
              className="input sm"
              value={assigneeVal}
              onChange={(e) => {
                const [assigneeType, assigneeId] = e.target.value ? e.target.value.split(":") : ["", ""];
                void patchTask({ assigneeType, assigneeId });
              }}
            >
              <option value="">Anyone</option>
              {(chat?.members ?? []).map((m) => (
                <option key={m.type + m.id} value={`${m.type}:${m.id}`}>
                  {m.type === "agent" ? agent(m.id)?.name : user(m.id)?.name}
                </option>
              ))}
              {task.assigneeType === "user" && user(task.assigneeId)?.leftAt && <option value={assigneeVal}>{personName(user(task.assigneeId))}</option>}
            </select>
          </div>
        </div>

        <div className="task-section">
          <div className="row" style={{ marginBottom: 8 }}>
            <span className="label" style={{ marginBottom: 0 }}>Description</span>
            {!editingDesc && (
              <button
                type="button"
                className="btn sm ghost"
                style={{ marginLeft: "auto" }}
                onClick={() => {
                  setDescDraft(task.description ?? "");
                  setEditingDesc(true);
                }}
              >
                <Icon n="edit" size="sm" />
                Edit
              </button>
            )}
          </div>
          {editingDesc ? (
            <div className="form" style={{ gap: 10 }}>
              <textarea
                className="input"
                rows={5}
                maxLength={10000}
                value={descDraft}
                onChange={(e) => setDescDraft(e.target.value)}
                placeholder="Write a description in Markdown…"
                aria-label="Task description"
                autoFocus
              />
              <div className="row" style={{ gap: 8 }}>
                <button type="button" className="btn primary sm" disabled={savingDesc} onClick={saveDesc}>
                  Save
                </button>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => {
                    setDescDraft(task.description ?? "");
                    setEditingDesc(false);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : task.description ? (
            <div className="task-desc-box">
              <Markdown text={task.description} />
            </div>
          ) : (
            <button
              type="button"
              className="task-desc-empty"
              onClick={() => {
                setDescDraft("");
                setEditingDesc(true);
              }}
            >
              Add a description…
            </button>
          )}
        </div>

        <div className="task-section">
          <div className="label">Comments</div>
          {comments.length === 0 ? (
            <div className="small muted" style={{ padding: "4px 0 8px" }}>
              No comments yet.
            </div>
          ) : (
            <div className="task-comments">
              {comments.map((cm) => {
                const a = cm.authorType === "agent" ? agent(cm.authorId) : undefined;
                const u = cm.authorType === "user" ? user(cm.authorId) : undefined;
                const authorName = a ? a.name : u ? u.name : "Someone";
                const canDelete = (cm.authorType === "user" && cm.authorId === me.id) || isAdmin;
                return (
                  <div key={cm.id} className="task-comment">
                    {a ? <AgentAv a={a} size={30} dot={false} /> : <UserAv u={u} size={30} />}
                    <div className="grow" style={{ minWidth: 0 }}>
                      <div className="task-comment-head">
                        <b>{authorName}</b>
                        <time className="small muted">{dayLabel(cm.ts)}</time>
                        {canDelete && (
                          <button
                            type="button"
                            className="btn icon ghost sm task-comment-del"
                            style={{ marginLeft: "auto" }}
                            aria-label="Delete comment"
                            onClick={() => deleteComment(cm.id)}
                          >
                            <Icon n="trash" size="sm" />
                          </button>
                        )}
                      </div>
                      <div className="task-comment-body">
                        <Markdown text={cm.body} />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="task-comment-compose">
        {mention && (
          <MentionPopover
            agents={chatAgents}
            matches={matches}
            sel={sel}
            onPick={pickMention}
            className="card mention-pop task-mention-pop"
          />
        )}
        <div className="field" style={mention ? { background: "var(--surface)", boxShadow: "inset 0 0 0 1.5px var(--accent)" } : undefined}>
          <textarea
            ref={ta}
            rows={1}
            maxLength={4000}
            value={commentText}
            placeholder={task.assigneeType === "agent" && agent(task.assigneeId) ? `Add a comment. Mention @${agent(task.assigneeId)!.handle} to wake them…` : "Add a comment…"}
            aria-label="Add a comment"
            {...mentionAria(!!mention && matches.length > 0, sel)}
            onChange={(e) => {
              setCommentText(e.target.value);
              detect(e.target.value, e.target.selectionStart);
            }}
            onKeyDown={onCommentKey}
            onClick={(e) => detect(commentText, e.currentTarget.selectionStart)}
            onBlur={() => setTimeout(() => setMention(null), 150)}
          />
          {chatAgents.length > 0 && (
            <button
              type="button"
              className="round"
              aria-label="Mention an agent"
              title="Mention an agent"
              onClick={() => {
                const next = commentText + (commentText && !/\s$/.test(commentText) ? " @" : "@");
                setCommentText(next);
                setMention({ q: "", start: next.length - 1 });
                ta.current?.focus();
              }}
            >
              <Icon n="at" />
            </button>
          )}
          <button
            type="button"
            className="round send"
            aria-label="Send comment"
            onClick={sendComment}
            disabled={sendingComment || !commentText.trim()}
          >
            <Icon n="send" />
          </button>
        </div>
      </div>
    </aside>
  );
}
