import { useQuery } from '@tanstack/react-query';
import { PURCHASE_ORDER_STATUS_CODES } from '@mp/sdk';
import { ArrowLeft, ExternalLink } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { Datum, ErrorBox, FavoriteButton, Loading, Status } from '../components';
import { date, money, number, purchaseOrderPageUrl } from '../format';

export default function PurchaseOrderDetail() {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ['purchase-order', code], queryFn: () => api.purchaseOrder(code) });

  if (q.isPending) return <Loading text="Loading purchase order…" />;
  if (q.isError) return <ErrorBox error={q.error} retry={() => q.refetch()} />;
  const o = q.data;
  const currency = o.TipoMoneda || 'CLP';
  const items = o.Items?.Listado ?? [];

  return (
    <article className="detail">
      <button className="btn btn--text back" onClick={() => navigate(-1)}>
        <ArrowLeft size={16} aria-hidden /> Back
      </button>

      <header className="detail__header">
        <div>
          <div className="row__line">
            <code className="code">{o.Codigo}</code>
            <Status name={PURCHASE_ORDER_STATUS_CODES[o.CodigoEstado] ?? o.Estado} />
            {o.Tipo && <span className="chip">{o.Tipo}</span>}
          </div>
          <h1>{o.Nombre}</h1>
          <div className="actions">
            <a className="btn btn--primary" href={purchaseOrderPageUrl(o.Codigo)} target="_blank" rel="noopener noreferrer">
              See official record <ExternalLink size={15} aria-hidden />
            </a>
            <FavoriteButton type="purchase-order" code={o.Codigo} name={o.Nombre} />
          </div>
        </div>
      </header>

      <div className="kpis">
        <div className="kpi">
          <span>Total</span>
          <strong>{money(o.Total, currency)}</strong>
        </div>
        <div className="kpi">
          <span>Net</span>
          <strong>{money(o.TotalNetoOC, currency)}</strong>
        </div>
        <div className="kpi">
          <span>Taxes</span>
          <strong>{money(o.Impuestos, currency)}</strong>
        </div>
      </div>

      {o.Descripcion && <p className="description">{o.Descripcion}</p>}

      <div className="grid">
        <section className="panel">
          <h2>Buyer</h2>
          <dl>
            <Datum label="Organization">
              {o.Comprador?.CodigoOrganismo ? (
                <Link to={`/purchase-orders?buyer=${o.Comprador.CodigoOrganismo}`}>{o.Comprador.NombreOrganismo}</Link>
              ) : (
                o.Comprador?.NombreOrganismo
              )}
            </Datum>
            <Datum label="Unit">{o.Comprador?.NombreUnidad}</Datum>
            <Datum label="Unit RUT">{o.Comprador?.RutUnidad}</Datum>
          </dl>
        </section>
        <section className="panel">
          <h2>Supplier</h2>
          <dl>
            <Datum label="Name">
              {o.Proveedor?.Codigo ? <Link to={`/purchase-orders?supplier=${o.Proveedor.Codigo}`}>{o.Proveedor.Nombre}</Link> : o.Proveedor?.Nombre}
            </Datum>
            <Datum label="RUT">{o.Proveedor?.RutSucursal}</Datum>
            <Datum label="Branch">{o.Proveedor?.NombreSucursal}</Datum>
            <Datum label="Commune / Region">{[o.Proveedor?.Comuna, o.Proveedor?.Region].filter(Boolean).join(', ') || '—'}</Datum>
          </dl>
        </section>
        <section className="panel">
          <h2>Dates and payment</h2>
          <dl>
            <Datum label="Created">{date(o.Fechas?.FechaCreacion)}</Datum>
            <Datum label="Sent">{date(o.Fechas?.FechaEnvio)}</Datum>
            <Datum label="Accepted">{date(o.Fechas?.FechaAceptacion)}</Datum>
            {o.Fechas?.FechaCancelacion && <Datum label="Cancelled">{date(o.Fechas.FechaCancelacion)}</Datum>}
            <Datum label="Payment terms">{o.FormaPago}</Datum>
            <Datum label="Funding">{o.Financiamiento}</Datum>
            {o.CodigoLicitacion && (
              <Datum label="Related tender">
                <Link to={`/tenders/${encodeURIComponent(o.CodigoLicitacion)}`}>{o.CodigoLicitacion}</Link>
              </Datum>
            )}
          </dl>
        </section>
      </div>

      <section className="panel">
        <h2>Items ({items.length})</h2>
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Product</th>
                <th>Specification</th>
                <th className="num">Quantity</th>
                <th className="num">Net price</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {items.map((it, i) => (
                <tr key={it.Correlativo ?? i}>
                  <td>
                    <strong>{it.Producto}</strong>
                    <div className="muted">{it.Categoria}</div>
                  </td>
                  <td>
                    {it.EspecificacionComprador}
                    {it.EspecificacionProveedor && <div className="muted">Supplier: {it.EspecificacionProveedor}</div>}
                  </td>
                  <td className="num">
                    {number(it.Cantidad)} {it.Unidad}
                  </td>
                  <td className="num">{money(it.PrecioNeto, it.Moneda || currency)}</td>
                  <td className="num">{money(it.Total, it.Moneda || currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </article>
  );
}
