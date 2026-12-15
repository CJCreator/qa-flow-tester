import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { initialFeed, plainFailure, type FeedState } from '../src/lib/translate';
import { TestingScreen } from '../src/screens/TestingScreen';

const render = (feed: FeedState) =>
  renderToStaticMarkup(
    createElement(TestingScreen, { host: 'example.test', feed, onStop: () => {}, onBackToPlan: () => {} })
  );

const count = (html: string, text: string) => html.split(text).length - 1;

describe('a stopped run on the Testing screen', () => {
  it('shows "Getting ready to test" nowhere once the run has failed', () => {
    const feed: FeedState = { ...initialFeed('product'), status: 'failed', failure: 'The check-up was stopped.' };
    const html = render(feed);
    expect(count(html, 'Getting ready to test')).toBe(0);
    expect(html).not.toContain('role="status"');
    expect(html).toContain('Testing stopped');
  });

  it('still shows the starting line once, and announces it, while the run is going', () => {
    const feed: FeedState = { ...initialFeed('product'), status: 'running' };
    const html = render(feed);
    // One visible line and one screen-reader announcement.
    expect(count(html, 'Getting ready to test')).toBe(2);
    expect(html).toContain('role="status"');
  });
});

describe('the page column on short and long pages', () => {
  it('reserves room for the scrollbar, so the title sits at the same edge on every page', () => {
    const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
    const html = css.match(/html \{[^}]*\}/)?.[0] ?? '';
    expect(html).toContain('scrollbar-gutter: stable');
  });
});

describe('the fallback failure message', () => {
  it('says what happened and what to do, without asking for the terminal', () => {
    const text = plainFailure(new Error('something unexpected'), 'product');
    expect(text).toContain('Something went wrong and the check-up stopped');
    expect(text).toContain('Wait a minute and try again');
    expect(text).toContain('check that the site opens in your browser');
    expect(text).not.toMatch(/terminal|whoever set up/);
  });
});
