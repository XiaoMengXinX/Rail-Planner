// Vector tiles of cnrail.geogv.org shared by the tile scanners: the tile source named by the map style, a cache
// keyed by that source, and Web Mercator tile positions.
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {VectorTile} from '@mapbox/vector-tile';
import {PbfReader} from 'pbf';
import {CACHE_DIR} from '../cache.mjs';

const STYLE = 'https://railmap.geogv.org/styles/wtrans2-general-default-zhcn/style.json';

export async function request(url) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(url, {signal: AbortSignal.timeout(20000)});
    } catch (error) {
      if (attempt === 2) throw new Error(`无法下载 ${url}`, {cause: error});
      await delay(1000 * (attempt + 1));
      continue;
    }
    if (response.ok || response.status === 404) return response;
    if (attempt === 2 || (response.status !== 429 && response.status < 500)) throw new Error(`${response.status} ${url}`);
    await response.body?.cancel();
    await delay(response.status === 429 ? 10000 : 1000 * (attempt + 1));
  }
}

export function tilePosition(lon, lat, zoom) {
  const scale = 2 ** zoom;
  return [(lon + 180) / 360 * scale, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * scale];
}

// Kilometres per tile unit at a tile row of `zoom`.
export function tileKilometres(y, zoom) {
  const latitude = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / 2 ** zoom)));
  return 40075.016686 * Math.cos(latitude) / 2 ** zoom;
}

export function tileRectangle(first, last) {
  const tiles = [];
  for (let x = Math.floor(Math.min(first[0], last[0])); x <= Math.floor(Math.max(first[0], last[0])); x++) {
    for (let y = Math.floor(Math.min(first[1], last[1])); y <= Math.floor(Math.max(first[1], last[1])); y++) tiles.push(`${x}/${y}`);
  }
  return tiles;
}

// The current tile source and a reader whose tiles are cached per source version, so reruns reuse them.
export async function openTiles() {
  const style = await (await request(STYLE)).json();
  const tileSource = style.sources.openmaptiles.url;
  const tileJSON = await (await request(tileSource)).json();
  const version = createHash('sha256').update(tileSource).update(tileJSON.tiles[0]).digest('hex').slice(0, 16);
  const tileCache = path.join(CACHE_DIR, 'geogv-tiles', version);
  await fs.mkdir(tileCache, {recursive: true});
  const stats = {downloads: 0, cacheHits: 0};
  const pending = new Map();
  function readTile(zoom, x, y) {
    const file = path.join(tileCache, `${zoom}-${x}-${y}.pbf`);
    if (!pending.has(file)) {
      pending.set(file, loadTile(file, zoom, x, y).finally(() => pending.delete(file)));
    }
    return pending.get(file);
  }

  async function loadTile(file, zoom, x, y) {
    let bytes;
    try {
      bytes = await fs.readFile(file);
      stats.cacheHits++;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const url = tileJSON.tiles[0].replace('{z}', zoom).replace('{x}', x).replace('{y}', y);
      const response = await request(url);
      bytes = response.status === 404 ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer());
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, bytes);
        await fs.rename(temporary, file);
      } catch (error) {
        await fs.rm(temporary, {force: true});
        throw error;
      }
      stats.downloads++;
    }
    return bytes.length ? new VectorTile(new PbfReader(bytes)).layers : {};
  }
  return {tileSource, tileJSON, detailZoom: tileJSON.maxzoom, readTile, stats};
}
