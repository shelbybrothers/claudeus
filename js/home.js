/*
 * js/home.js (owner: landing): the home page, section by section, with live Claudeus data.
 *
 * Sections and their modules:
 *   CRT chapters         js/home-crt.js  hero, ASCII market, ticker tape (every stock logo), $ANT, lore, legion
 *   pink OS field        js/home-os.js   clock, Game of Life glider (css), dithered planet, live spread table
 *   live facts           here            "N Stocks In M Pools, One Price." + block or snapshot note
 *   Manual vs Flash      js/home-race.js real engine quote of the best live route (or a labelled estimate)
 *   Spread.Heatmap and the charts        js/home-charts.js
 * Data: js/home-data.js (js/chain.js readUniverse, with its data/pools.json snapshot fallback).
 */
import { shellReady } from './shell.js';
import { block as fmtBlock, date as fmtDate } from './format.js';
import { onUniverse, startUniverse, stats } from './home-data.js';
import { initOs, ditherPlanet, renderSpread } from './home-os.js';
import { initRace, setRaceUniverse } from './home-race.js';
import { renderHeat, renderScatter, renderBands, renderTiers } from './home-charts.js';
import { initCrt, paintCrt } from './home-crt.js';

// ------------------------------------------------------------------ fit stages (fixed design size, scaled to width)

function fitStages() {
  const stages = [...document.querySelectorAll('[data-fit]')];
  const apply = (stage) => {
    const box = stage.parentElement;
    const w = box.clientWidth;
    const design = Number(stage.dataset.fit) || w;
    if (w > 0) stage.style.setProperty('--fit', String(w / design));
  };
  stages.forEach(apply);
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) {
        const stage = e.target.querySelector(':scope > [data-fit]');
        if (stage) apply(stage);
      }
    });
    for (const s of stages) ro.observe(s.parentElement);
  } else {
    window.addEventListener('resize', () => stages.forEach(apply));
  }
}

// ------------------------------------------------------------------ live text

function setLive(name, text) {
  for (const el of document.querySelectorAll(`[data-live="${name}"]`)) {
    if (el.textContent !== text) el.textContent = text;
  }
}

function footNote(u) {
  if (u.source === 'live' && u.block) return `*Live Uniswap v3 pools on Robinhood Chain, read at block ${fmtBlock(u.block)}`;
  if (u.source === 'live') return '*Live Uniswap v3 pools on Robinhood Chain, read this minute';
  return `*Uniswap v3 pools on Robinhood Chain, snapshot ${fmtDate(u.snapshotDate)}`;
}

function paintFacts(u) {
  const s = stats(u);
  setLive('stocks', String(s.stocks));
  setLive('pools', String(s.pools));
  setLive('foot', footNote(u));
}

// ------------------------------------------------------------------ boot

async function boot() {
  await shellReady;
  fitStages();

  initCrt();

  const field = document.getElementById('os-field');
  initOs(field);
  ditherPlanet(document.getElementById('os-dither'), { cell: 2 });
  ditherPlanet(document.getElementById('heat-dither'), { cell: 3, zoom: 1.45, spin: -0.7 });
  initRace(document.getElementById('race'));

  const spread = document.getElementById('os-spread');
  const heat = document.getElementById('heat');
  const scatter = document.getElementById('scatter');
  const bands = document.getElementById('bands');
  const tiers = document.getElementById('tiers');

  onUniverse((u) => {
    paintFacts(u);
    paintCrt(u);
    renderSpread(spread, u);
    renderHeat(heat, u);
    renderScatter(scatter, u);
    renderBands(bands, u);
    renderTiers(tiers, u);
    setRaceUniverse(u);
  });

  // the first read starts as soon as the page is up; refreshes pause while the tab is hidden
  startUniverse();
}

boot().catch((e) => console.warn('home: boot failed', e));
