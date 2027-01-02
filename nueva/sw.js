// Guarda la pantalla para que abra rápido. Los datos vienen de Firebase (copia en vivo) o de Google.
// Versión NUEVA (carpeta nueva/): su propia caché; nunca borra la de la app instalada.
const CACHE = 'reparaciones-nueva-v63';
// Bandeja de envíos: en Android, cuando vuelve la señal Chrome despierta esto y manda lo pendiente aunque la app esté cerrada.
try { importScripts('envios.js'); } catch (e) { }
self.addEventListener('sync', e => {
  if (e.tag !== 'envios' || !self.ENVIOS) return;
  e.waitUntil(ENVIOS.enviar().then(r => { if (r && r.quedan && navigator.onLine) throw new Error('quedan ' + r.quedan); }));   // si queda algo, Chrome vuelve a intentar más tarde
});
const ARCHIVOS = ['./', './index.html', './envios.js', './manifest.webmanifest'];
const OPCIONALES = ['./fb.js', '../config.js', '../icon-192.png', '../icon-512.png', '../favicon.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ARCHIVOS).then(() => Promise.all(OPCIONALES.map(u => c.add(u).catch(() => {}))))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('reparaciones-nueva-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return; // Google y fotos: directo a la red
  e.respondWith(
    fetch(e.request).then(r => {
      const copia = r.clone();
      caches.open(CACHE).then(c => c.put(e.request, copia));
      return r;
    }).catch(() => caches.match(e.request))
  );
});
