/* Bandeja de envíos — lo que se carga queda guardado en el equipo y se manda a Google cuando hay señal.
 * La usan la app y el service worker (en Android, Chrome la despierta al volver la señal aunque la app esté cerrada).
 * Un envío: {k, tipo:"lote"|"rep", id, dep, op, tit, resu, datos, files:[{fk,name,type,cat,ok}], hecho, t, error}
 *  - "fn": una función suelta {fn, args} (confirmarFactura, descartarFactura(s), anularReparacion)
 *  - "rep": guardarReparacion(datos.v, op, datos.nota)  (alta o edición desde el formulario; el alta lleva uid)
 *  - "lote": guardarLote(id, op, {lid, campos, ops, nota, control})
 *  - dep: si se cargó sobre un alta que todavía no tenía número, la k de esa alta (se espera a que llegue).
 * Nada se repite: el alta lleva uid, el lote lid y cada foto su marca (fk).
 */
(function (G) {
  "use strict";
  const CANAL = "rep_envios";
  let dbp = null;
  const db = () => dbp || (dbp = new Promise((ok, ko) => {
    const r = indexedDB.open("rep_envios", 1);
    r.onupgradeneeded = () => { const d = r.result; d.createObjectStore("e", { keyPath: "k" }); d.createObjectStore("f"); d.createObjectStore("cfg"); };
    r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error);
  }));
  const tx = (st, m, fn) => db().then(d => new Promise((ok, ko) => {
    const t = d.transaction(st, m); let res;
    const q = fn(t); if (q && typeof q === "object" && "onsuccess" in q) q.onsuccess = () => { res = q.result; };
    t.oncomplete = () => ok(res); t.onerror = t.onabort = () => ko(t.error);
  }));
  const bc = (() => { try { return new BroadcastChannel(CANAL); } catch (e) { return null; } })();
  const avisar = x => { try { bc && bc.postMessage(x); } catch (e) { } try { G.dispatchEvent && G.dispatchEvent(new CustomEvent("envios", { detail: x })); } catch (e) { } };

  const E = {
    cfg: { get: k => tx("cfg", "readonly", t => t.objectStore("cfg").get(k)), set: (k, v) => tx("cfg", "readwrite", t => t.objectStore("cfg").put(v, k)) },
    lista: () => tx("e", "readonly", t => t.objectStore("e").getAll()).then(L => (L || []).sort((a, b) => a.k < b.k ? -1 : a.k > b.k ? 1 : 0)),
    nuevaK: () => "E" + Date.now().toString(36).padStart(9, "0") + Math.random().toString(36).slice(2, 7),
    /** Guarda un envío con sus archivos (Blob ya achicados). files: [{blob,name,type,cat}] */
    poner: async (e, files) => {
      e.k = e.k || E.nuevaK(); e.t = e.t || Date.now();
      e.files = (files || []).map((f, i) => ({ fk: e.k + "-" + i, name: f.name, type: f.type, cat: f.cat, ok: false }));
      await tx(["e", "f"], "readwrite", t => { (files || []).forEach((f, i) => t.objectStore("f").put(f.blob, e.k + "-" + i)); t.objectStore("e").put(e); });
      avisar({ t: "nuevo", k: e.k });
      return e;
    },
    guardar: e => tx("e", "readwrite", t => t.objectStore("e").put(e)),
    quitar: async k => {
      const e = await tx("e", "readonly", t => t.objectStore("e").get(k));
      await tx(["e", "f"], "readwrite", t => { (e && e.files || []).forEach(f => t.objectStore("f").delete(f.fk)); t.objectStore("e").delete(k); });
      avisar({ t: "quitado", k });
    },
    blob: fk => tx("f", "readonly", t => t.objectStore("f").get(fk)),
    enviando: false,
    avisar
  };

  async function b64(blob) {
    const u = new Uint8Array(await blob.arrayBuffer()); let s = "";
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return btoa(s);
  }
  class SinRed extends Error { }
  // errores pasajeros de Google (planilla ocupada, demasiados pedidos, tiempo agotado): se reintenta solo, no se marca como error
  const PASAJERO = /bloqueo|lock|tiempo de espera|timed? ?out|too many times|demasiad|service (is )?unavailable|servicio no disponible|try again|intent[aá] de nuevo|internal error|error interno|límite de tiempo|exceeded maximum execution/i;
  E.pasajero = m => PASAJERO.test(String(m || ''));
  async function llamar(fn, args, nopub, ek) {
    const api = await E.cfg.get("api"), clave = await E.cfg.get("clave");
    if (!api || !clave) throw new SinRed("falta la conexión configurada");
    let r;
    try { r = await fetch(api, { method: "POST", body: JSON.stringify(Object.assign({ fn, args, clave, sin: true }, nopub ? { nopub: true } : {}, ek ? { ek } : {})) }); }
    catch (e) { throw new SinRed("sin conexión"); }
    let j;
    try { j = await r.json(); } catch (e) { throw new SinRed("respuesta cortada"); }
    if (!j.ok) { if (j.error === "CLAVE") throw new SinRed("clave"); if (E.pasajero(j.error)) throw new SinRed("ocupado: " + j.error); throw new Error(j.error || "error de Google"); }
    return j;
  }
  // reemplaza el Nº provisorio "…k" por el definitivo en lo que se manda
  const fijar = (x, de, a) => typeof x === "string" ? (x === de ? a : x) : Array.isArray(x) ? x.map(y => fijar(y, de, a)) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, fijar(v, de, a)])) : x;

  /** Manda todo lo pendiente, en orden. Un solo envío a la vez aunque estén la app y el service worker. */
  E.enviar = () => {
    const correr = async () => {
      let L = await E.lista(), fsv = 0, quedan = 0;
      E.enviando = true; avisar({ t: "enviando", n: L.length });
      try {
        for (let e of L) {
          if (e.error && E.pasajero(e.error)) { e.error = ""; await E.guardar(e); }   // los que quedaron trabados por un error pasajero se reintentan
          if (e.error && !e.reintentar) { quedan++; continue; }   // con error: espera que alguien toque Reintentar o Descartar
          if (e.dep) {
            const id = await E.cfg.get("alta_" + e.dep);
            if (!id) { quedan++; continue; }   // el alta todavía no llegó
            e.datos = fijar(e.datos, "…" + e.dep, id); e.id = id; e.dep = ""; await E.guardar(e);
          }
          try {
            // si vienen fotos, solo el último paso relee la planilla y sube a Firebase (una vez por envío, no una por foto)
            const faltan = e.files.filter(f => !f.ok).length;
            if (!e.hecho) {
              avisar({ t: "paso", k: e.k, que: "datos" });
              let j;
              if (e.tipo === "rep") j = await llamar("guardarReparacion", [e.datos.v, e.op, e.datos.nota || ""], faltan > 0, e.k);
              else if (e.tipo === "fn") j = await llamar(e.datos.fn, e.datos.args, faltan > 0, e.k);   // confirmar/descartar factura, anular
              else j = await llamar("guardarLote", [e.id, e.op, e.datos], faltan > 0, e.k);
              const d = j.data || {};
              if (e.tipo === "rep" && d.id) { e.id = d.id; if (!e.datos.v.id) await E.cfg.set("alta_" + e.k, d.id); }
              e.hecho = true; e.aviso = d.aviso || ""; e.error = ""; e.reintentar = false; fsv = j.fsv || fsv; await E.guardar(e);
            }
            const P = e.files.filter(f => !f.ok);
            for (let i = 0; i < P.length; i++) {
              const f = P[i], bl = await E.blob(f.fk);
              if (bl) {
                avisar({ t: "paso", k: e.k, que: "foto", i: i + 1, n: P.length });
                const j = await llamar("subirArchivo", [e.id, f.name, f.type, await b64(bl), e.op, f.cat, "", f.fk], i < P.length - 1, e.k);
                fsv = j.fsv || fsv;
              }
              f.ok = true; await E.guardar(e);
              await tx("f", "readwrite", t => t.objectStore("f").delete(f.fk));
            }
            await E.quitar(e.k);
            avisar({ t: "hecho", k: e.k, id: e.id, tit: e.tit, resu: e.resu, aviso: e.aviso, fsv });
          } catch (err) {
            if (err instanceof SinRed) { quedan += L.length - L.indexOf(e); avisar({ t: "sinred", motivo: err.message }); break; }
            e.error = String(err && err.message || err); e.reintentar = false; await E.guardar(e); quedan++;
            avisar({ t: "error", k: e.k, error: e.error });
          }
        }
      } finally { E.enviando = false; avisar({ t: "fin", quedan }); }
      return { quedan, fsv };
    };
    if (G.navigator && navigator.locks) return navigator.locks.request("rep_envios", { ifAvailable: true }, lock => lock ? correr() : { ocupado: true });
    return correr();
  };
  E.canal = CANAL;
  G.ENVIOS = E;
})(self);
