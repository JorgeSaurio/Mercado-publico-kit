import { Check, ChevronLeft, ChevronRight, Inbox, Star, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { NavLink, useSearchParams } from 'react-router-dom';
import { favorites, useIsFavorite, type Favorite } from './favorites';
import { ago, daysUntil } from './format';
import { clearLocalData } from './localData';

/** Tone per status (tender or purchase order). Shown as a dot + text, never color alone. */
const TONE: Record<string, string> = {
  Published: 'green',
  Accepted: 'green',
  Received: 'green',
  Awarded: 'blue',
  'Sent to supplier': 'blue',
  Closed: 'gray',
  'Pending receipt': 'amber',
  Suspended: 'amber',
  Void: 'red',
  Revoked: 'red',
  Cancelled: 'red',
};

export function Status({ name }: { name?: string }) {
  if (!name) return null;
  return (
    <span className={`status status--${TONE[name] ?? 'gray'}`}>
      <i aria-hidden />
      {name}
    </span>
  );
}

/** Days left until closing: the figure that decides whether you can still bid. */
export function Deadline({ closing, open, large }: { closing?: string | null; open: boolean; large?: boolean }) {
  const d = open ? daysUntil(closing) : null;
  const cls = `deadline ${large ? 'deadline--large' : ''}`;
  if (d == null || d < 0) {
    return (
      <div className={`${cls} deadline--closed`} aria-label="No open deadline">
        <strong aria-hidden>—</strong>
        <span>closed</span>
      </div>
    );
  }
  const tone = d <= 1 ? 'red' : d <= 3 ? 'amber' : '';
  const text = d === 0 ? 'Closes today' : `Closes in ${d} day${d === 1 ? '' : 's'}`;
  return (
    <div className={`${cls} ${tone ? `deadline--${tone}` : ''}`} aria-label={text} title={text}>
      <strong aria-hidden>{d === 0 ? 'Today' : d}</strong>
      <span aria-hidden>{d === 0 ? 'closes' : d === 1 ? 'day' : 'days'}</span>
    </div>
  );
}

export function Loading({ text = 'Loading…' }: { text?: string }) {
  return (
    <div className="loading" role="status">
      <span className="spinner" aria-hidden /> {text}
    </div>
  );
}

/** Placeholder rows while the first response arrives: reserves the space and avoids jumps. */
export function Skeleton({ rows = 6, text = 'Loading…' }: { rows?: number; text?: string }) {
  return (
    <div role="status">
      <span className="sr-only">{text}</span>
      <ul className="ledger skeleton" aria-hidden>
        {Array.from({ length: rows }, (_, i) => (
          <li className="row" key={i}>
            <b />
            <div>
              <b style={{ width: '30%' }} />
              <b style={{ width: `${55 + ((i * 17) % 35)}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ErrorBox({ error, retry }: { error: unknown; retry?: () => void }) {
  const msg = error instanceof Error ? error.message : 'An unexpected error occurred';
  return (
    <div className="notice notice--error" role="alert">
      <strong>Could not load.</strong> {msg}
      {retry && (
        <button className="btn btn--text" onClick={retry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="empty">
      <Inbox size={28} strokeWidth={1.5} aria-hidden />
      <div>{children}</div>
    </div>
  );
}

export function Pagination({ total, page, perPage }: { total: number; page: number; perPage: number }) {
  const [sp, setSp] = useSearchParams();
  const pages = Math.max(1, Math.ceil(total / perPage));
  if (pages <= 1) return null;
  const go = (p: number) => {
    const n = new URLSearchParams(sp);
    n.set('page', String(p));
    setSp(n);
    window.scrollTo({ top: 0 });
  };
  return (
    <nav className="pagination" aria-label="Pagination">
      <button className="btn" disabled={page <= 1} onClick={() => go(page - 1)}>
        <ChevronLeft size={16} aria-hidden /> Previous
      </button>
      <span>
        {page} / {pages}
      </span>
      <button className="btn" disabled={page >= pages} onClick={() => go(page + 1)}>
        Next <ChevronRight size={16} aria-hidden />
      </button>
    </nav>
  );
}

export function ResultsMeta({ total, updatedAt, fromCache }: { total: number; updatedAt: string; fromCache: boolean }) {
  return (
    <p className="meta" aria-live="polite">
      <strong>{total.toLocaleString('en-US')}</strong> result{total === 1 ? '' : 's'} · data from {ago(updatedAt)}
      {fromCache && <span title="Response served from the server cache"> · cached</span>}
    </p>
  );
}

export function FavoriteButton(props: Omit<Favorite, 'addedAt'>) {
  const active = useIsFavorite(props.type, props.code);
  const label = active ? 'Remove from saved' : 'Save to follow it';
  return (
    <button
      className={`favorite ${active ? 'favorite--active' : ''}`}
      aria-pressed={active}
      aria-label={`${label}: ${props.code}`}
      title={label}
      onClick={() => favorites.toggle(props)}
    >
      <Star size={20} strokeWidth={1.75} fill={active ? 'currentColor' : 'none'} aria-hidden />
    </button>
  );
}

export function Datum({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="datum">
      <dt>{label}</dt>
      <dd>{children ?? '—'}</dd>
    </div>
  );
}

/** Switches between the two ways of looking up companies (suppliers by RUT / buying organizations). */
export function CompanySelector() {
  return (
    <nav className="selector" aria-label="Company type">
      <NavLink to="/suppliers" className={({ isActive }) => (isActive ? 'active' : '')}>
        Suppliers
      </NavLink>
      <NavLink to="/buyers" className={({ isActive }) => (isActive ? 'active' : '')}>
        Buyers
      </NavLink>
    </nav>
  );
}

/** Hook to read/write filters in the URL (so links can be shared). */
export function useUrlFilters<T extends Record<string, string>>(defaults: T) {
  const [sp, setSp] = useSearchParams();
  const values = Object.fromEntries(Object.keys(defaults).map((k) => [k, sp.get(k) ?? defaults[k]])) as T;
  const page = Math.max(1, Number(sp.get('page')) || 1);
  const active = Object.keys(defaults).filter((k) => k !== 'q' && values[k] && values[k] !== defaults[k]).length;
  const apply = (updates: Partial<T>) => {
    const n = new URLSearchParams();
    const all = { ...values, ...updates };
    for (const [k, v] of Object.entries(all)) if (v && v !== defaults[k]) n.set(k, v);
    setSp(n); // changing filters goes back to page 1
  };
  return { values, page, apply, active };
}

/** Deletes the data the app stored on the device. Asks for confirmation on a second tap. */
export function ClearLocalData() {
  const [phase, setPhase] = useState<'start' | 'confirm' | 'done'>('start');
  if (phase === 'done') {
    return (
      <p className="confirmed" role="status">
        <Check size={16} aria-hidden /> Data on this device deleted.
      </p>
    );
  }
  if (phase === 'confirm') {
    return (
      <div className="confirm" role="group" aria-label="Confirm deletion">
        <span>Your saved items and the queries stored for offline use will be deleted.</span>
        <button
          className="btn btn--danger"
          onClick={async () => {
            await clearLocalData();
            setPhase('done');
          }}
        >
          Yes, delete
        </button>
        <button className="btn btn--text" onClick={() => setPhase('start')}>
          Cancel
        </button>
      </div>
    );
  }
  return (
    <button className="btn" onClick={() => setPhase('confirm')}>
      <Trash2 size={16} aria-hidden /> Delete data on this device
    </button>
  );
}
