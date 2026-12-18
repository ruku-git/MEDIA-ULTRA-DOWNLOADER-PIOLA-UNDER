# Zen Media Downloader

Extensión para **Zen Browser / Firefox** y **Chrome / Edge** que agrega un botón de **Descargar** con
estilo nativo en:

| Sitio | Dónde aparece el botón | Qué descarga |
|---|---|---|
| **X / Twitter** | En la barra de acciones del post, justo a la izquierda de *Guardar* (bookmark) | Videos (máxima calidad MP4), GIFs (MP4) y fotos en resolución original |
| **Instagram** | Posts del feed: a la izquierda de *Guardar*. Reels: arriba de la columna, sobre el ♥. Historias: en la cabecera, junto a pausa | Videos, reels, fotos, carruseles e historias (también destacadas) |
| **TikTok** | Arriba de la columna de acciones, sobre el ♥ (feed, página del video, modal) | Video sin marca de agua en la mejor calidad disponible, y posts de fotos |
| **YouTube** | Al inicio de la fila de acciones, a la izquierda de 👍/👎. También en Shorts | Menú de calidad: 4K/1440p (WebM), 1080p a 144p (MP4) o solo audio (M4A) |

Cada botón copia el estilo del sitio (tamaño, colores, hover, modo claro/oscuro) y muestra un
**tooltip** al pasar el cursor, como los botones originales. El texto sigue el idioma de la página
(español, inglés, portugués, francés, alemán, italiano).

## Instalación en Zen

### Opción A — temporal (para probar, se quita al cerrar el navegador)

1. Abrí `about:debugging#/runtime/this-firefox`.
2. **Cargar complemento temporal…** → elegí `extension/manifest.json`.

### Opción B — permanente sin firmar

1. Generá el paquete: `node build.mjs` → crea `dist/zen-media-downloader-<versión>.xpi`.
2. En `about:config` poné `xpinstall.signatures.required` en `false` (las versiones oficiales de
   Firefox ignoran esta opción; si tu Zen también la ignora, usá la opción A o la C).
3. `about:addons` → ⚙️ → **Instalar complemento desde archivo…** → elegí el `.xpi`.

### Opción C — permanente firmado (recomendada)

Mozilla firma gratis extensiones "unlisted" (no aparecen en la tienda) y el `.xpi` firmado se
instala de forma permanente en cualquier Firefox/Zen.

1. Iniciá sesión en [addons.mozilla.org](https://addons.mozilla.org/developers/) y generá tus
   claves en [Manage API Keys](https://addons.mozilla.org/developers/addon/api/key/)
   (*JWT issuer* y *JWT secret*).
2. En la carpeta del proyecto ejecutá `./sign.ps1`. Te pide las dos claves (el secreto no se
   muestra ni queda en el historial), sube la extensión y descarga el `.xpi` firmado en
   `dist/signed/`. Suele tardar uno o dos minutos.
3. En `about:debugging` quitá la versión temporal (**Remove**) y después en `about:addons` → ⚙️ →
   **Instalar complemento desde archivo…** elegí el `.xpi` de `dist/signed/`.

Para actualizar: subí `version` en `extension/manifest.json`, volvé a ejecutar `./sign.ps1` e
instalá el nuevo `.xpi` encima (cada firma necesita un número de versión nuevo).

> Si después de instalar no aparecen los botones, en `about:addons` → *Zen Media Downloader* →
> **Permisos**, verificá que el acceso a los sitios esté activado.

## Instalación en Chrome y Edge

1. Generá los paquetes: `node build.mjs` → crea `dist/chromium/` (carpeta) y
   `dist/zen-media-downloader-chromium-<versión>.zip`.
2. Abrí `chrome://extensions` (Chrome) o `edge://extensions` (Edge) y activá el **Modo de
   desarrollador**.
3. **Cargar descomprimida** → elegí la carpeta `dist/chromium`.

Queda instalada aunque cierres el navegador. Para actualizar: volvé a ejecutar `node build.mjs` y
tocá **Recargar** (↻) en la tarjeta de la extensión; después recargá las pestañas abiertas.

> Chrome Web Store no permite extensiones que descarguen videos de YouTube, así que publicarla ahí
> no es viable; la carga descomprimida funciona sin restricciones.

## Uso

- **X**: un clic descarga todo el contenido del post (si tiene varias fotos, se bajan todas). Si el
  post solo cita a otro que tiene el video, se descarga ese.
- **Instagram**: en los carruseles, el clic abre un menú para elegir *Solo esta (2 de 5)* (la que
  estás viendo) o *Álbum completo (5)*. **Shift+clic** baja el álbum completo directo.
  En las **historias** (y destacadas) el botón está en la cabecera, entre pausa y *…*, y baja la
  historia que se está mostrando; hacer clic no pausa ni salta la historia.
- **TikTok**: descarga en H.264 si hay 720p o más (se abre en cualquier reproductor); si no, la
  mejor calidad aunque sea HEVC. Para forzar: en la consola de tiktok.com
  `localStorage.setItem('zmd-tiktok-codec', 'h264')` o `'best'`.
- **YouTube**: el clic abre un menú con calidades y tamaño aproximado. Las calidades de video se
  arman uniendo video y audio en el navegador (progreso en el botón y en el aviso, con *Cancelar*);
  *Solo audio* baja un `.m4a`. Por encima de 1080p (1440p, 4K, 8K) YouTube solo ofrece video VP9,
  así que esas calidades se guardan como `.webm` (VP9 + Opus): se abren en VLC, en el navegador y
  en el Reproductor multimedia de Windows 11.

## Cómo funciona

```
platform/chromium/        Solo lo que cambia en Chrome/Edge: manifest, service worker, documento
                          offscreen (blobs y unión de video) e íconos PNG. El build le suma
                          extension/content y extension/lib.
extension/
├─ manifest.json          MV3 para Firefox/Zen
├─ background.js          Gestor de descargas (downloads API, Referer de los CDN, reintento con
│                         cookies si una descarga directa falla, unión de video+audio de YouTube)
├─ lib/mp4merge.js        Une el video y el audio de YouTube (MP4 fragmentado/DASH o MP4 normal)
│                         en un solo .mp4, sin recodificar y sin dependencias
├─ lib/webmmerge.js       Lo mismo para WebM (VP9 + Opus: 1440p/4K/8K), con índice para adelantar
└─ content/
   ├─ hook.js             Corre en el contexto de la página: lee las respuestas de las APIs de cada
   │                      sitio (de ahí salen las URLs reales de los videos) y permite hacer
   │                      peticiones "como la página"
   ├─ common.js / .css    API compartida: tooltip, toast, menú, i18n, puente con hook.js, descargas
   ├─ twitter.js / .css
   ├─ instagram.js / .css
   ├─ tiktok.js / .css
   └─ youtube.js / .css
```

- Los videos de estos sitios se reproducen como `blob:` (MSE), así que la URL real se obtiene de
  las respuestas de sus APIs internas, de los datos embebidos en el HTML o, si no están, pidiéndolas
  a la API del sitio con tu sesión.
- Las descargas van al gestor de descargas del navegador (carpeta de descargas por defecto), con
  nombres como `x_usuario_1861234567890.mp4` o `Título del video (1080p).mp4`.
- YouTube entrega el video HD y el audio por separado: la extensión descarga ambos y los une en un
  único MP4 dentro del navegador (verás el progreso en el botón y en un aviso abajo a la izquierda).

## Depuración

En la consola de la página: `localStorage.setItem('zmd-debug', '1')` y recargá para ver los logs
`[ZMD]`. Los errores del background se ven en `about:debugging` → *Inspeccionar*.

## Limitaciones

- Los sitios cambian su HTML y sus APIs seguido; si un botón deja de aparecer, los selectores están
  agrupados al inicio de cada `content/<sitio>.js`.
- YouTube: las URLs se piden con clientes alternativos de la API de YouTube (lista editable al
  inicio de `content/youtube.js`; hoy funciona `VISIONOS`, hasta 1080p). Videos con restricción de
  edad, solo para miembros, en vivo o con DRM no se pueden bajar.
- Instagram: los videos (posts, reels e historias) se bajan en la versión de archivo único que
  ofrece Instagram (hasta 720p).
- YouTube 4K: los archivos son grandes (un video de 10 minutos en 4K pesa ~1,3 GB) y se arman en la
  memoria del navegador antes de guardarse, así que hace falta RAM libre de sobra.
- Chrome/Edge: el fondo es un *service worker*; una descarga individual que tarde más de ~5 minutos
  en bajar puede cortarse (límite de Chrome). En la práctica las descargas tardan segundos.
- Usala para contenido propio o con permiso del autor; respetá los términos de cada plataforma.
