import { useQuery } from '@tanstack/react-query';
import { TENDER_STATUS_CODES, TENDER_TYPES } from '@mp/sdk';
import { ArrowLeft, ExternalLink, Share2 } from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AiAnalysis } from '../AiAnalysis';
import { api } from '../api';
import { Datum, Deadline, ErrorBox, FavoriteButton, Loading, Status } from '../components';
import { date, money, number, safeOfficialUrl, tenderPageUrl } from '../format';

export default function TenderDetail() {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ['tender', code], queryFn: () => api.tender(code) });

  if (q.isPending) return <Loading text="Loading tender…" />;
  if (q.isError) return <ErrorBox error={q.error} retry={() => q.refetch()} />;
  const t = q.data;
  const status = TENDER_STATUS_CODES[t.CodigoEstado] ?? t.Estado;
  const closing = t.Fechas?.FechaCierre ?? t.FechaCierre;
  const items = t.Items?.Listado ?? [];

  const share = async () => {
    const data = { title: t.Nombre, text: `Tender ${t.CodigoExterno}`, url: tenderPageUrl(t.CodigoExterno) };
    if (navigator.share) await navigator.share(data).catch(() => undefined);
    else await navigator.clipboard?.writeText(data.url);
  };

  return (
    <article className="detail">
      <button className="btn btn--text back" onClick={() => navigate(-1)}>
        <ArrowLeft size={16} aria-hidden /> Back
      </button>

      <header className="detail__header">
        <div>
          <div className="row__line">
            <code className="code">{t.CodigoExterno}</code>
            <Status name={status} />
            {t.Tipo && <span className="chip" title={TENDER_TYPES[t.Tipo]}>{t.Tipo}</span>}
          </div>
          <h1>{t.Nombre}</h1>
          <div className="actions">
            <a className="btn btn--primary" href={tenderPageUrl(t.CodigoExterno)} target="_blank" rel="noopener noreferrer">
              {t.CodigoEstado === 5 ? 'Bid on Mercado Público' : 'See official record'} <ExternalLink size={15} aria-hidden />
            </a>
            <button className="btn" onClick={share}>
              <Share2 size={15} aria-hidden /> Share
            </button>
            <FavoriteButton type="tender" code={t.CodigoExterno} name={t.Nombre} extra={closing ?? undefined} />
          </div>
        </div>
        <Deadline closing={closing} open={t.CodigoEstado === 5} large />
      </header>

      {t.Descripcion && <p className="description">{t.Descripcion}</p>}

      <AiAnalysis code={t.CodigoExterno} />

      <div className="grid">
        <section className="panel">
          <h2>Buyer</h2>
          <dl>
            <Datum label="Organization">
              {t.Comprador?.CodigoOrganismo ? (
                <Link to={`/tenders?status=todos&buyer=${t.Comprador.CodigoOrganismo}`}>{t.Comprador.NombreOrganismo}</Link>
              ) : (
                t.Comprador?.NombreOrganismo
              )}
            </Datum>
            <Datum label="Unit">{t.Comprador?.NombreUnidad}</Datum>
            <Datum label="Commune / Region">
              {[t.Comprador?.ComunaUnidad, t.Comprador?.RegionUnidad].filter(Boolean).join(', ') || '—'}
            </Datum>
            <Datum label="Unit RUT">{t.Comprador?.RutUnidad}</Datum>
          </dl>
        </section>

        <section className="panel">
          <h2>Amounts and conditions</h2>
          <dl>
            <Datum label="Estimated amount">{money(t.MontoEstimado, t.Moneda)}</Datum>
            <Datum label="Type">{t.Tipo ? `${t.Tipo} · ${TENDER_TYPES[t.Tipo] ?? ''}` : '—'}</Datum>
            <Datum label="Stages">{t.Etapas}</Datum>
            <Datum label="Complaints against the buyer">{number(t.CantidadReclamos)}</Datum>
            <Datum label="Contract duration">
              {t.TiempoDuracionContrato ? `${t.TiempoDuracionContrato} ${t.TipoDuracionContrato ?? ''}` : '—'}
            </Datum>
          </dl>
        </section>

        <section className="panel">
          <h2>Key dates</h2>
          <dl>
            <Datum label="Published">{date(t.Fechas?.FechaPublicacion)}</Datum>
            <Datum label="Questions close">{date(t.Fechas?.FechaFinal)}</Datum>
            <Datum label="Answers published">{date(t.Fechas?.FechaPubRespuestas)}</Datum>
            <Datum label="Closing">{date(t.Fechas?.FechaCierre ?? t.FechaCierre)}</Datum>
            <Datum label="Technical opening">{date(t.Fechas?.FechaActoAperturaTecnica)}</Datum>
            <Datum label="Estimated award">{date(t.Fechas?.FechaEstimadaAdjudicacion)}</Datum>
            {t.Fechas?.FechaAdjudicacion && <Datum label="Awarded on">{date(t.Fechas.FechaAdjudicacion)}</Datum>}
          </dl>
        </section>

        {t.Adjudicacion && (
          <section className="panel">
            <h2>Award</h2>
            <dl>
              <Datum label="Resolution no.">{t.Adjudicacion.Numero}</Datum>
              <Datum label="Date">{date(t.Adjudicacion.Fecha)}</Datum>
              <Datum label="No. of bidders">{number(t.Adjudicacion.NumeroOferentes)}</Datum>
              {safeOfficialUrl(t.Adjudicacion.UrlActa) && (
                <Datum label="Award record">
                  <a href={safeOfficialUrl(t.Adjudicacion.UrlActa)} target="_blank" rel="noopener noreferrer">
                    See record <ExternalLink size={13} aria-hidden />
                  </a>
                </Datum>
              )}
            </dl>
          </section>
        )}
      </div>

      <section className="panel">
        <h2>Items ({items.length})</h2>
        {items.length === 0 ? (
          <p>No items reported.</p>
        ) : (
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Product</th>
                  <th>Category</th>
                  <th className="num">Quantity</th>
                  <th>Awarded to</th>
                  <th className="num">Unit price</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it, i) => (
                  <tr key={`${it.Correlativo ?? i}`}>
                    <td>{it.Correlativo ?? i + 1}</td>
                    <td>
                      <strong>{it.NombreProducto}</strong>
                      {it.Descripcion && <div className="muted">{it.Descripcion}</div>}
                    </td>
                    <td>{it.Categoria}</td>
                    <td className="num">
                      {number(it.Cantidad)} {it.UnidadMedida}
                    </td>
                    <td>
                      {it.Adjudicacion?.NombreProveedor ? (
                        <>
                          {it.Adjudicacion.NombreProveedor}
                          <div className="muted">{it.Adjudicacion.RutProveedor}</div>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="num">{money(it.Adjudicacion?.MontoUnitario, t.Moneda)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </article>
  );
}
