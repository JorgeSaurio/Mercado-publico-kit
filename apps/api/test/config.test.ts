import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const base = { MP_MOCK: 'true' };

describe('config', () => {
  it('rejects TRUST_PROXY=true (it would let clients spoof their IP)', () => {
    expect(() => loadConfig({ ...base, TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
    expect(loadConfig({ ...base, TRUST_PROXY: '1' }).TRUST_PROXY).toBe('1');
  });

  it('rejects CORS_ORIGINS="*" in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', CORS_ORIGINS: '*' })).toThrow(/CORS_ORIGINS/);
    expect(loadConfig({ ...base, CORS_ORIGINS: '*' }).CORS_ORIGINS).toEqual(['*']);
  });

  it('AGENTS_URL requires AGENTS_TOKEN', () => {
    expect(() => loadConfig({ ...base, AGENTS_URL: 'http://agents:8000' })).toThrow(/AGENTS_TOKEN/);
  });

  it('refuses to start with v1 variable names instead of silently using defaults', () => {
    expect(() => loadConfig({ ...base, HISTORICO_RETENCION_DIAS: '90' })).toThrow(/HISTORICO_RETENCION_DIAS → HISTORY_RETENTION_DAYS/);
    expect(() => loadConfig({ ...base, AGENTES_ANALISIS_GLOBAL_POR_DIA: '50' })).toThrow(/AGENTS_ANALYSIS_GLOBAL_PER_DAY/);
    expect(() => loadConfig({ ...base, AGENTES_MODELO: 'x' })).toThrow(/AGENTES_MODELO \(see \.env\.example\)/);
  });
});
