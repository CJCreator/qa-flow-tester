import { describe, it, expect } from 'vitest';
import { isSameSite, withoutWww, wwwTwin } from '../src/same-site.js';

describe('isSameSite', () => {
  it('treats a host and its www twin as one site, whatever the case', () => {
    expect(isSameSite('www.mghealthtech.com', 'mghealthtech.com')).toBe(true);
    expect(isSameSite('mghealthtech.com', 'www.mghealthtech.com')).toBe(true);
    expect(isSameSite('WWW.Example.com', 'example.COM')).toBe(true);
    expect(isSameSite('www.localhost:3001', 'localhost:3001')).toBe(true);
  });

  it('keeps other subdomains, other domains and other ports apart', () => {
    expect(isSameSite('app.example.com', 'example.com')).toBe(false);
    expect(isSameSite('www2.example.com', 'example.com')).toBe(false);
    expect(isSameSite('www.mghealthtech.com', 'arocord.com')).toBe(false);
    expect(isSameSite('localhost:3001', 'localhost:3002')).toBe(false);
  });
});

describe('same-site rule details', () => {
  it('ignores default ports, which URL.host leaves out', () => {
    expect(isSameSite(new URL('https://a.com:443/').host, new URL('https://a.com/').host)).toBe(true);
    expect(isSameSite(new URL('http://a.com:80/').host, new URL('http://www.a.com/').host)).toBe(true);
  });

  it('keeps a different port apart, www twin or not', () => {
    expect(isSameSite('a.com:8080', 'a.com')).toBe(false);
    expect(isSameSite('www.a.com:8080', 'a.com:8080')).toBe(true);
    expect(isSameSite('www.a.com:8080', 'a.com:9090')).toBe(false);
  });

  it('compares IPv6 hosts as they are', () => {
    expect(isSameSite('[::1]:3000', '[::1]:3000')).toBe(true);
    expect(isSameSite('[::1]:3000', '[::1]:3001')).toBe(false);
    expect(isSameSite('[::1]:3000', '[::2]:3000')).toBe(false);
  });

  it('withoutWww and wwwTwin', () => {
    expect(withoutWww('WWW.Example.com')).toBe('example.com');
    expect(withoutWww('app.example.com')).toBe('app.example.com');
    expect(wwwTwin('Example.com')).toBe('www.example.com');
    expect(wwwTwin('www.example.com')).toBe('example.com');
  });
});
