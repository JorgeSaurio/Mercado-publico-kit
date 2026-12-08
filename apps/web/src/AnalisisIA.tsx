import { useQuery } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import { useState } from 'react';
import { api } from './api';
import { Cargando, ErrorCaja } from './components';
import { hace } from './formato';

function Lista({ titulo, items }: { titulo: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <>
      <h3>{titulo}</h3>
      <ul>
        {items.map((t, i) => (
          <li key={i}>{t}</li>
        ))}
      </ul>
    </>
  );
}

/**
 * Análisis de la licitación con IA, bajo demanda: solo se pide al tocar el botón (cada análisis
 * nuevo tiene costo en el servidor). Se muestra únicamente si el servidor lo tiene activado.
 */
export function AnalisisIA({ codigo }: { codigo: string }) {
  const [pedido, setPedido] = useState(false);
  const salud = useQuery({ queryKey: ['salud'], queryFn: api.salud, staleTime: 5 * 60_000 });
  const q = useQuery({
    queryKey: ['analisis', codigo],
    queryFn: () => api.analisisLicitacion(codigo),
    enabled: pedido,
    retry: false,
    staleTime: 60 * 60_000,
  });

  if (!salud.data?.analisis) return null;

  return (
    <section className="panel" aria-labelledby="titulo-analisis">
      <h2 id="titulo-analisis">
        <Sparkles size={16} aria-hidden /> Análisis con IA
      </h2>
      {!pedido ? (
        <>
          <p className="sutil">
            Resumen, condiciones, riesgos y preguntas sugeridas a partir de los datos públicos de la licitación. No
            reemplaza la lectura de las bases.
          </p>
          <button className="btn" onClick={() => setPedido(true)}>
            <Sparkles size={15} aria-hidden /> Analizar licitación
          </button>
        </>
      ) : q.isPending ? (
        <Cargando texto="Analizando… puede tardar hasta un minuto." />
      ) : q.isError ? (
        <ErrorCaja error={q.error} reintentar={() => q.refetch()} />
      ) : (
        <div className="analisis" aria-live="polite">
          <p>{q.data.analisis.resumen}</p>
          <p>
            <span className="chip">Complejidad {q.data.analisis.complejidad}</span>
          </p>
          <Lista titulo="Qué se compra" items={q.data.analisis.que_se_compra} />
          <Lista titulo="Requisitos y condiciones" items={q.data.analisis.requisitos_y_condiciones} />
          <Lista
            titulo="Fechas clave"
            items={q.data.analisis.fechas_clave.map((f) => `${f.hito}: ${f.fecha}`)}
          />
          <Lista titulo="Riesgos y alertas" items={q.data.analisis.riesgos_y_alertas} />
          <Lista titulo="Preguntas para el foro" items={q.data.analisis.preguntas_para_el_comprador} />
          <h3>Perfil de proveedor</h3>
          <p>{q.data.analisis.perfil_proveedor}</p>
          <p className="sutil">
            Generado por IA {hace(q.data.generado)}. Puede contener errores: verifica en la ficha oficial.
          </p>
        </div>
      )}
    </section>
  );
}
