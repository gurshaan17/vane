import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import type { ListedModel } from '@gateway/shared';
import { account, ApiError } from '../account/api.js';
import { useSession, useUser } from '../account/session.js';
import {
  fromSummary,
  migrateLegacy,
  titleFrom,
  type ChatMessage,
  type Conversation,
  type ReplyMeta,
} from '../chat/history.js';
import { Markdown } from '../chat/Markdown.js';
import { RoutingDetails } from '../chat/RoutingDetails.js';
import { streamChat } from '../chat/stream.js';
import {
  ArrowUpIcon,
  InfoIcon,
  PlusIcon,
  StopIcon,
  TrashIcon,
} from '../components/icons.js';
import { Link } from '../Link.js';
import { costMicros, perMillion, usd } from '../money.js';

const MODEL_KEY = 'vane-chat-model';
const PREFERRED = 'auto';

/** Display names for the provider prefix of a model ID. */
const PROVIDER_NAMES: Record<string, string> = {
  gemini: 'Google Gemini',
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
};
const providerOf = (id: string) => id.split('/')[0];

/** Models grouped by provider, in the order the gateway lists them. */
function byProvider(models: ListedModel[]) {
  const groups = new Map<string, ListedModel[]>();
  for (const model of models) {
    const provider = providerOf(model.id);
    groups.set(provider, [...(groups.get(provider) ?? []), model]);
  }
  return [...groups].map(([provider, list]) => ({
    provider,
    label: PROVIDER_NAMES[provider] ?? provider,
    models: list,
  }));
}

const newId = () => crypto.randomUUID();
/** Only called from event handlers, never while rendering. */
const timestamp = () => Date.now();

function rememberedModel() {
  try {
    return localStorage.getItem(MODEL_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Chat with any model on the account's credit. Conversations are saved to the account. */
export function ChatPage() {
  const user = useUser();
  const { refresh } = useSession();
  const [models, setModels] = useState<ListedModel[]>();
  const [modelError, setModelError] = useState<string>();
  const [model, setModel] = useState(rememberedModel);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  );
  const [syncError, setSyncError] = useState<string>();
  /** Conversations changed since they were last saved to the account. */
  const unsaved = useRef(new Set<string>());
  const [activeId, setActiveId] = useState<string>();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const active = conversations.find((c) => c.id === activeId);
  const priced = new Map(
    (models ?? []).flatMap((m) => (m.pricing ? [[m.id, m.pricing]] : [])),
  );
  const selected =
    model && models?.some((m) => m.id === model)
      ? model
      : (models?.find((m) => m.id === PREFERRED) ?? models?.[0])?.id;

  useEffect(() => {
    const abort = new AbortController();
    account
      .models({ signal: abort.signal })
      .then(({ data }) => setModels(data))
      .catch((error: unknown) => {
        if (!abort.signal.aborted)
          setModelError(
            error instanceof Error ? error.message : 'Could not load models',
          );
      });
    return () => abort.abort();
  }, []);

  // The account's conversations, after uploading any this browser kept on its own.
  useEffect(() => {
    const abort = new AbortController();
    const signal = abort.signal;
    void (async () => {
      try {
        let { chats } = await account.chats({ signal });
        const uploaded = await migrateLegacy(
          user.id,
          new Set(chats.map((chat) => chat.id)),
          ({ id, title, model, messages }) =>
            account.saveChat(id, { title, model, messages }, { signal }),
        );
        if (uploaded) ({ chats } = await account.chats({ signal }));
        if (signal.aborted) return;
        const saved = new Set(chats.map((chat) => chat.id));
        // Keep a chat started while the list was loading.
        setConversations((local) => [
          ...local.filter((c) => !saved.has(c.id)),
          ...chats.map(fromSummary),
        ]);
        setListState('ready');
      } catch {
        if (!signal.aborted) setListState('error');
      }
    })();
    return () => abort.abort();
  }, [user.id]);

  // Save between replies, not on every streamed piece.
  useEffect(() => {
    if (busy) return;
    for (const id of [...unsaved.current]) {
      unsaved.current.delete(id);
      const c = conversations.find((item) => item.id === id);
      if (!c?.messages) continue;
      account
        .saveChat(id, { title: c.title, model: c.model, messages: c.messages })
        .then(
          () => setSyncError(undefined),
          () => {
            // Retried with the next change to this chat.
            unsaved.current.add(id);
            setSyncError('This chat could not be saved to your account.');
          },
        );
    }
  }, [busy, conversations]);

  // Stop a reply that is still streaming when leaving the page.
  useEffect(() => () => controller.current?.abort(), []);

  // Follow the reply as it streams, unless the reader scrolled up.
  useEffect(() => {
    const element = scroller.current;
    if (element && stick.current) element.scrollTop = element.scrollHeight;
  }, [active?.messages]);

  const update = (id: string, change: (c: Conversation) => Conversation) =>
    setConversations((list) => list.map((c) => (c.id === id ? change(c) : c)));

  const patchReply = (
    id: string,
    change: (reply: ChatMessage) => ChatMessage,
  ) =>
    update(id, (c) => ({
      ...c,
      messages: c.messages?.map((m, i, all) =>
        i === all.length - 1 ? change(m) : m,
      ),
    }));

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || busy || !selected || (active && !active.messages)) return;
    const history = (active?.messages ?? []).filter(
      (m) => m.content && !m.meta?.error,
    );
    const id = active?.id ?? newId();
    const conversation: Conversation = {
      id,
      title: active?.title ?? titleFrom(text),
      model: selected,
      updatedAt: timestamp(),
      messages: [
        ...(active?.messages ?? []),
        { role: 'user', content: text },
        { role: 'assistant', content: '' },
      ],
    };
    setConversations((list) => [
      conversation,
      ...list.filter((c) => c.id !== id),
    ]);
    setActiveId(id);
    setDraft('');
    setBusy(true);
    stick.current = true;
    const abort = new AbortController();
    controller.current = abort;
    let meta: ReplyMeta = {};
    try {
      const result = await streamChat(
        {
          model: selected,
          messages: [...history, { role: 'user', content: text }].map(
            ({ role, content }) => ({ role, content }),
          ),
          signal: abort.signal,
        },
        (piece) =>
          patchReply(id, (reply) => ({
            ...reply,
            content: reply.content + piece,
          })),
      );
      const pricing = result.model ? priced.get(result.model) : undefined;
      meta = {
        model: result.model,
        cached: result.cached,
        stopped: abort.signal.aborted,
        routing: result.routing,
        inputTokens: result.usage?.inputTokens,
        outputTokens: result.usage?.outputTokens,
        costMicros: result.cached
          ? 0
          : result.usage && pricing
            ? costMicros(
                pricing,
                result.usage.inputTokens,
                result.usage.outputTokens,
              )
            : undefined,
      };
    } catch (error) {
      meta = {
        error:
          error instanceof ApiError
            ? error.code === 'insufficient_credits'
              ? 'insufficient_credits'
              : error.message
            : 'The reply failed',
      };
    } finally {
      patchReply(id, (reply) => ({ ...reply, meta }));
      update(id, (c) => ({ ...c, updatedAt: timestamp() }));
      unsaved.current.add(id);
      controller.current = null;
      setBusy(false);
      void refresh();
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      void send();
    }
  };

  const remove = (id: string) => {
    setConversations((list) => list.filter((c) => c.id !== id));
    if (id === activeId) setActiveId(undefined);
    unsaved.current.delete(id);
    account.deleteChat(id).catch((error: unknown) => {
      // Never saved, or already gone: nothing to delete.
      if (!(error instanceof ApiError && error.status === 404))
        setSyncError('This chat could not be deleted from your account.');
    });
  };

  /** Show a conversation, fetching its messages the first time. */
  const open = async (id: string) => {
    const conversation = conversations.find((c) => c.id === id);
    setActiveId(id);
    if (conversation) chooseModel(conversation.model);
    if (conversation?.messages) return;
    try {
      const { chat } = await account.chat(id);
      update(id, (c) => ({ ...c, messages: chat.messages }));
    } catch {
      setSyncError('This chat could not be opened. Try again.');
      setActiveId((current) => (current === id ? undefined : current));
    }
  };

  const chooseModel = (id: string) => {
    setModel(id);
    try {
      localStorage.setItem(MODEL_KEY, id);
    } catch {
      // Not remembered; fine.
    }
  };

  const total = active?.messages?.reduce(
    (sum, m) => sum + (m.meta?.costMicros ?? 0),
    0,
  );

  return (
    <div className="chat-page">
      <aside className="chat-list" aria-label="Conversations">
        <button
          type="button"
          className="new-chat"
          disabled={busy}
          onClick={() => setActiveId(undefined)}
        >
          <PlusIcon />
          New chat
        </button>
        <ul>
          {conversations.map((c) => (
            <li key={c.id} className={c.id === activeId ? 'current' : ''}>
              <button
                type="button"
                className="chat-title"
                disabled={busy}
                aria-current={c.id === activeId ? 'true' : undefined}
                onClick={() => void open(c.id)}
              >
                {c.title}
              </button>
              <button
                type="button"
                className="icon-button delete-chat"
                aria-label={`Delete “${c.title}”`}
                title="Delete chat"
                disabled={busy}
                onClick={() => remove(c.id)}
              >
                <TrashIcon />
              </button>
            </li>
          ))}
        </ul>
        {syncError && (
          <p className="form-error small" role="alert">
            {syncError}
          </p>
        )}
        <p className="muted small">
          {listState === 'loading'
            ? 'Loading your chats…'
            : listState === 'error'
              ? 'Your saved chats could not be loaded. Reload to try again.'
              : 'Chats are saved to your account.'}
        </p>
      </aside>

      <section className="chat">
        <div className="chat-toolbar">
          <label>
            <span className="muted small">Model</span>
            <select
              value={selected ?? ''}
              disabled={!models || busy}
              onChange={(event) => chooseModel(event.target.value)}
            >
              {!models && <option value="">Loading models…</option>}
              {models
                ?.filter((m) => m.id === 'auto')
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    auto: Vane picks a model
                  </option>
                ))}
              {models &&
                byProvider(models.filter((m) => m.id !== 'auto')).map(
                  (group) => (
                    <optgroup key={group.provider} label={group.label}>
                      {group.models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {`${m.id.replace(/^[^/]+\//, '')}${
                            m.pricing
                              ? ` · ${perMillion(m.pricing.input_per_1m_usd)} in / ${perMillion(m.pricing.output_per_1m_usd)} out per 1M`
                              : ''
                          }`}
                        </option>
                      ))}
                    </optgroup>
                  ),
                )}
            </select>
          </label>
          {total !== undefined && total > 0 && (
            <span className="muted small chat-total">
              This chat: {usd(total)}
            </span>
          )}
        </div>
        {modelError && (
          <p className="form-error" role="alert">
            {modelError}
          </p>
        )}

        <div
          className="messages"
          ref={scroller}
          onScroll={(event) => {
            const el = event.currentTarget;
            stick.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
          aria-live="polite"
          aria-busy={busy}
        >
          {!active ? (
            <div className="chat-empty">
              <h1>Playground</h1>
              <p className="muted">
                Try any model. Each reply is charged to your balance at the
                prices shown, and the cost appears under the reply.
              </p>
            </div>
          ) : !active.messages ? (
            <p className="muted chat-loading">Loading this chat…</p>
          ) : (
            active.messages.map((message, index, all) => (
              <Message
                key={index}
                message={message}
                streaming={busy && index === all.length - 1}
              />
            ))
          )}
        </div>

        <form className="composer" onSubmit={(event) => void send(event)}>
          <div className="composer-box">
            <label className="visually-hidden" htmlFor="chat-input">
              Message
            </label>
            <textarea
              id="chat-input"
              rows={2}
              placeholder="Message Vane…"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
            />
            {busy ? (
              <button
                type="button"
                className="send-button"
                aria-label="Stop"
                title="Stop"
                onClick={() => controller.current?.abort()}
              >
                <StopIcon />
              </button>
            ) : (
              <button
                type="submit"
                className="send-button"
                aria-label="Send"
                title="Send"
                disabled={
                  !draft.trim() || !selected || (!!active && !active.messages)
                }
              >
                <ArrowUpIcon />
              </button>
            )}
          </div>
          <p className="composer-hint">
            Enter to send · Shift+Enter for a new line · Each reply is charged
            to your balance
          </p>
        </form>
      </section>
    </div>
  );
}

function Message({
  message,
  streaming,
}: {
  message: ChatMessage;
  streaming: boolean;
}) {
  const { meta } = message;
  const [explained, setExplained] = useState(false);
  const detailsId = useId();
  if (message.role === 'user')
    return <div className="message user">{message.content}</div>;
  return (
    <div className="message assistant">
      {message.content ? (
        <Markdown text={message.content} />
      ) : streaming ? (
        <div className="muted thinking">Thinking…</div>
      ) : null}
      {meta?.error === 'insufficient_credits' ? (
        <p className="form-error" role="alert">
          Your balance is too low for this request.{' '}
          <Link to="/app/usage">See usage and credits</Link>
        </p>
      ) : meta?.error ? (
        <p className="form-error" role="alert">
          {meta.error}
        </p>
      ) : meta && !streaming ? (
        <>
          <p className="reply-meta muted small">
            {meta.model && (
              <span className="reply-model">
                {meta.model.replace(/^[^/]+\//, '')}
                {meta.routing && (
                  <button
                    type="button"
                    className="routing-toggle"
                    aria-expanded={explained}
                    aria-controls={detailsId}
                    aria-label="Why this model?"
                    title="Why this model?"
                    onClick={() => setExplained((open) => !open)}
                  >
                    <InfoIcon />
                  </button>
                )}
              </span>
            )}
            {[
              meta.stopped ? 'Stopped' : undefined,
              meta.cached
                ? 'Cached: free'
                : meta.inputTokens !== undefined
                  ? `${meta.inputTokens} in · ${meta.outputTokens} out tokens`
                  : undefined,
              meta.costMicros !== undefined && !meta.cached
                ? usd(meta.costMicros)
                : undefined,
            ]
              .filter(Boolean)
              .map((part, i) => (meta.model || i ? ` · ${part}` : part))
              .join('')}
          </p>
          {explained && meta.routing && (
            <RoutingDetails
              id={detailsId}
              routing={meta.routing}
              model={meta.model}
              cached={meta.cached}
            />
          )}
        </>
      ) : null}
    </div>
  );
}
