import { describe, expect, it } from 'vitest';
import { stem, tokenize } from '../../../src/retrieval/tokenizer';

describe('tokenize', () => {
  it.each([
    ['The legacy SOAP gateway', ['legacy', 'soap', 'gateway']],
    ['Use OAuth2 for REST v2', ['use', 'oauth2', 'oauth', 'rest', 'v2']],
    ['IE11 support', ['ie11', 'ie', 'support']],
    ['deploy to eu-west-1', ['deploy', 'eu-west-1', 'eu', 'west', '1']],
    ['retry_count and maxRetries', ['retry_count', 'retry', 'count', 'maxretry', 'max', 'retry']],
    ['XMLHttpRequest', ['xmlhttprequest', 'xml', 'http', 'request']],
    ['SOAPGateway', ['soapgateway', 'soap', 'gateway']],
    ['Café über naïve', ['cafe', 'uber', 'naiv']],
    ['日本語 テキスト', ['日本語', 'テキスト']],
    ['caching cached caches', ['cach', 'cach', 'cach']],
    ['Release v2.1, then stop.', ['releas', 'v2.1', 'v2', '1', 'stop']],
    ['', []],
  ])('%s', (text, expected) => {
    expect(tokenize(text)).toEqual(expected);
  });

  it('drops stopwords and negations for BM25 but can keep negations for predicates', () => {
    expect(tokenize("We will not use it, don't, never")).toEqual(['use']);
    expect(tokenize("We will not use it, don't, never", { keepNegations: true })).toEqual([
      'not',
      'use',
      'dont',
      'never',
    ]);
  });

  it('can skip stemming and drops terms longer than a posting key', () => {
    expect(tokenize('Caching services', { stem: false })).toEqual(['caching', 'services']);
    expect(tokenize(`${'a'.repeat(65)} ok`)).toEqual(['ok']);
  });
});

describe('stem', () => {
  it.each([
    ['endpoints', 'endpoint'],
    ['policies', 'policy'],
    ['retried', 'retry'],
    ['integration', 'integrat'],
    ['integrating', 'integrat'],
    ['deprecated', 'deprecat'],
    ['running', 'run'],
    ['using', 'use'],
    ['authorisation', 'authoriz'],
    ['authorize', 'authoriz'],
    ['quickly', 'quick'],
    ['rated', 'rate'],
    ['agreed', 'agre'],
    ['awareness', 'awar'],
    ['relational', 'relat'],
    ['conditional', 'condition'],
    ['classes', 'class'],
    ['status', 'status'],
    ['analysis', 'analysis'],
    ['api', 'api'],
    ['v2', 'v2'],
    ['k8s', 'k8s'],
  ])('%s -> %s', (word, expected) => {
    expect(stem(word)).toBe(expected);
  });
});
