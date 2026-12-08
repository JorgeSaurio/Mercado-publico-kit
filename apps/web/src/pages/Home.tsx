import { useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { Deadline, ErrorBox, FavoriteButton, Skeleton, Status } from '../components';
import { date, daysUntil, longDate } from '../format';

// Tender/purchase order codes look like NNNN-NN-XXNN
const LOOKS_LIKE_CODE = /^\d{2,8}-\d{1,6}-[A-Z0-9]{2,6}$/i;
const MAX = 200;

export default function Home() {
  const navigate = useNavigate();
  const [text, setText] = useState('');

  const active = useQuery({
    queryKey: ['home', 'active'],
    queryFn: () => api.tenders({ status: 'activas', sort: 'closing_asc', perPage: MAX }),
  });
  const ordersToday = useQuery({ queryKey: ['home', 'orders'], queryFn: () => api.purchaseOrders({ status: 'todos', perPage: 1 }) });

  // They come sorted by closing date: the first 200 are the most urgent
  const urgent = (active.data?.items ?? []).filter((t) => {
    const d = daysUntil(t.FechaCierre);
    return d != null && d >= 0 && d <= 3;
  });

  const search = (e: React.FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    if (LOOKS_LIKE_CODE.test(t)) {
      // Tenders end in L1/LE/LP…; purchase orders in SE/CM/AG…
      const isTender = /-(L[1EPQRS]|E2|CO|B2|H2|I2|O[12])\d*$/i.test(t);
      navigate(isTender ? `/tenders/${encodeURIComponent(t.toUpperCase())}` : `/purchase-orders/${encodeURIComponent(t.toUpperCase())}`);
    } else {
      navigate(`/tenders?q=${encodeURIComponent(t)}`);
    }
  };

  const total = active.data?.total;

  return (
    <>
      <section className="hero">
        <p className="eyebrow">{longDate()}</p>
        <h1>Chilean government tenders, sorted by what closes first.</h1>
        <p>
          {total != null ? (
            <>
              <strong>{total.toLocaleString('en-US')}</strong> processes open right now on Mercado Público.
            </>
          ) : (
            'Processes open right now on Mercado Público.'
          )}{' '}
          Search by keyword (the data is in Spanish) or paste a code.
        </p>
        <form className="searchbar" onSubmit={search} role="search">
          <Search size={18} aria-hidden />
          <input
            type="search"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="aseo industrial, notebooks, 1509-5-L114…"
            aria-label="Search tenders by keyword or code"
            enterKeyHint="search"
          />
          <button className="btn btn--primary" aria-label="Search">
            <span className="searchbar__text">Search</span>
            <Search size={16} aria-hidden className="searchbar__icon" />
          </button>
        </form>
      </section>

      <div className="figures">
        <Link to="/tenders" className="figure">
          <span>Open now</span>
          <strong>{total != null ? total.toLocaleString('en-US') : '—'}</strong>
        </Link>
        <Link to="/tenders?status=activas" className="figure">
          <span>Closing in 3 days or less</span>
          <strong>{active.data ? `${urgent.length.toLocaleString('en-US')}${urgent.length >= MAX ? '+' : ''}` : '—'}</strong>
        </Link>
        <Link to="/purchase-orders" className="figure">
          <span>Purchase orders today</span>
          <strong>{ordersToday.data ? ordersToday.data.total.toLocaleString('en-US') : '—'}</strong>
        </Link>
      </div>

      <section aria-labelledby="t-urgent">
        <div className="section__title">
          <h2 id="t-urgent">Closing soon</h2>
          <Link to="/tenders">See all</Link>
        </div>
        {active.isPending && <Skeleton rows={5} text="Loading tenders…" />}
        {active.isError && <ErrorBox error={active.error} retry={() => active.refetch()} />}
        {active.data && urgent.length === 0 && <p className="meta">Nothing closes in the next 3 days.</p>}
        {urgent.length > 0 && (
          <ul className="ledger">
            {urgent.slice(0, 8).map((t) => (
              <li className="row" key={t.CodigoExterno}>
                <Link to={`/tenders/${encodeURIComponent(t.CodigoExterno)}`} className="row__link">
                  <Deadline closing={t.FechaCierre} open />
                  <div className="row__body">
                    <div className="row__line">
                      <code className="code">{t.CodigoExterno}</code>
                      <Status name={t.statusName} />
                    </div>
                    <h3>{t.Nombre}</h3>
                    <small>Closes {date(t.FechaCierre)}</small>
                  </div>
                </Link>
                <div className="row__action">
                  <FavoriteButton type="tender" code={t.CodigoExterno} name={t.Nombre} extra={t.FechaCierre ?? undefined} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
