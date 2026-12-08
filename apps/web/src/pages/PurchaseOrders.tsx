import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { PURCHASE_ORDER_STATUSES, PURCHASE_ORDER_STATUS_LABELS, todayInChile } from '@mp/sdk';
import { SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { Empty, ErrorBox, FavoriteButton, Pagination, ResultsMeta, Skeleton, Status, useUrlFilters } from '../components';

const PER_PAGE = 25;
const DEFAULTS = { status: 'todos', date: '', buyer: '', supplier: '', q: '' };

export default function PurchaseOrders() {
  const { values: f, page, apply, active } = useUrlFilters(DEFAULTS);
  const [showFilters, setShowFilters] = useState(false);

  const query = useQuery({
    queryKey: ['purchase-orders', f, page],
    queryFn: () => api.purchaseOrders({ ...f, page, perPage: PER_PAGE }),
    placeholderData: keepPreviousData,
  });

  return (
    <section>
      <header className="page-header">
        <h1>Purchase orders</h1>
        <p>What government bodies bought, by day and status. Useful to see prices and who sells what.</p>
      </header>

      <form
        className="filters"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          apply(Object.fromEntries(new FormData(e.currentTarget).entries()) as Record<string, string>);
          setShowFilters(false);
        }}
      >
        <label className="field field--wide">
          <span>Search</span>
          <input name="q" type="search" defaultValue={f.q} placeholder="Name or code" key={`q-${f.q}`} enterKeyHint="search" />
        </label>
        <div className={`filters__extra ${showFilters ? 'open' : ''}`} id="order-filters">
          <label className="field">
            <span>Status</span>
            <select name="status" defaultValue={f.status} key={`s-${f.status}`}>
              {PURCHASE_ORDER_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {PURCHASE_ORDER_STATUS_LABELS[s]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Date</span>
            <input name="date" type="date" max={todayInChile()} defaultValue={f.date} key={`d-${f.date}`} />
          </label>
          <label className="field">
            <span>Buyer code</span>
            <input name="buyer" inputMode="numeric" pattern="\d*" defaultValue={f.buyer} key={`b-${f.buyer}`} />
          </label>
          <label className="field">
            <span>Supplier code</span>
            <input name="supplier" inputMode="numeric" pattern="\d*" defaultValue={f.supplier} key={`p-${f.supplier}`} />
          </label>
        </div>
        <div className="filters__actions">
          <button
            className="btn filters__toggle"
            type="button"
            aria-expanded={showFilters}
            aria-controls="order-filters"
            onClick={() => setShowFilters((v) => !v)}
          >
            <SlidersHorizontal size={16} aria-hidden /> Filters {active > 0 && <span className="counter">{active}</span>}
          </button>
          <button className="btn btn--primary" type="submit">
            Search
          </button>
          {active > 0 && (
            <button className="btn btn--text" type="button" onClick={() => apply(DEFAULTS)}>
              Clear
            </button>
          )}
        </div>
      </form>

      {query.isPending && <Skeleton text="Querying purchase orders…" />}
      {query.isError && <ErrorBox error={query.error} retry={() => query.refetch()} />}
      {query.data && (
        <>
          <ResultsMeta {...query.data.meta} total={query.data.total} />
          {query.data.items.length === 0 ? (
            <Empty>No purchase orders match these filters.</Empty>
          ) : (
            <ul className={`ledger ${query.isPlaceholderData ? 'ledger--loading' : ''}`} aria-busy={query.isPlaceholderData}>
              {query.data.items.map((o) => (
                <li className="row row--simple" key={o.Codigo}>
                  <Link to={`/purchase-orders/${encodeURIComponent(o.Codigo)}`} className="row__link">
                    <div className="row__body">
                      <div className="row__line">
                        <code className="code">{o.Codigo}</code>
                        <Status name={o.statusName} />
                      </div>
                      <h3>{o.Nombre}</h3>
                    </div>
                  </Link>
                  <div className="row__action">
                    <FavoriteButton type="purchase-order" code={o.Codigo} name={o.Nombre} />
                  </div>
                </li>
              ))}
            </ul>
          )}
          <Pagination total={query.data.total} page={page} perPage={PER_PAGE} />
        </>
      )}
    </section>
  );
}
