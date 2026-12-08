import { Download, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Deadline, Empty } from '../components';
import { favorites, useFavorites, type Favorite } from '../favorites';
import { date } from '../format';

function exportCsv(list: Favorite[]) {
  const rows = [['type', 'code', 'name', 'closing', 'added'], ...list.map((f) => [f.type, f.code, f.name, f.extra ?? '', f.addedAt])];
  // Neutralizes formula injection (CSV injection): Excel/LibreOffice execute cells starting with = + - @
  const cell = (c: unknown) => {
    const s = String(c);
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  // Semicolon: Excel with a Spanish (Chile) locale uses it as the list separator
  const csv = rows.map((r) => r.map(cell).join(';')).join('\n');
  const url = URL.createObjectURL(new Blob([String.fromCharCode(0xfeff) + csv], { type: 'text/csv;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: 'mercado-publico-saved.csv' });
  a.click();
  URL.revokeObjectURL(url);
}

export default function Saved() {
  const list = useFavorites();

  return (
    <section>
      <header className="page-header page-header--actions">
        <div>
          <h1>Saved</h1>
          <p>
            Tenders and orders you follow. They stay on this device only and are never sent to any server.{' '}
            <Link to="/privacy">Clear device data</Link>
          </p>
        </div>
        {list.length > 0 && (
          <button className="btn" onClick={() => exportCsv(list)}>
            <Download size={16} aria-hidden /> Export CSV
          </button>
        )}
      </header>

      {list.length === 0 ? (
        <Empty>Nothing saved yet. Use the star on a tender or purchase order to follow it here.</Empty>
      ) : (
        <ul className="ledger">
          {list.map((f) => {
            const isTender = f.type === 'tender';
            return (
              <li key={`${f.type}-${f.code}`} className={`row ${isTender ? '' : 'row--simple'}`}>
                <Link
                  to={isTender ? `/tenders/${encodeURIComponent(f.code)}` : `/purchase-orders/${encodeURIComponent(f.code)}`}
                  className="row__link"
                >
                  {isTender && <Deadline closing={f.extra} open />}
                  <div className="row__body">
                    <div className="row__line">
                      <span className="chip">{isTender ? 'Tender' : 'Purchase order'}</span>
                      <code className="code">{f.code}</code>
                    </div>
                    <h3>{f.name}</h3>
                    {f.extra && <small>Closes {date(f.extra)}</small>}
                  </div>
                </Link>
                <div className="row__action">
                  <button
                    className="btn btn--text btn--icon"
                    aria-label={`Remove ${f.code} from saved`}
                    title="Remove"
                    onClick={() => favorites.remove(f.type, f.code)}
                  >
                    <X size={18} aria-hidden />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
