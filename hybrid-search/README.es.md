<div align="center">

# Hybrid Search para OpenCode Rune

**Búsqueda web que enrutas tú: una cadena de respaldo ordenada sobre los proveedores integrados de OpenCode más Brave, extracción opcional de páginas y una sola página nativa de ajustes para modos, orden y claves.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OpenCode Rune](https://img.shields.io/badge/OpenCode%20Rune-contrato%201.22-6f42c1)](https://github.com/anomalyco/opencode-rune)
[![Plugin](https://img.shields.io/badge/plugin-JavaScript-f1e05a)](#desarrollo)

[English](README.md) · [Recorrido](#recorrido) · [Cómo funciona](#cómo-funciona) · [Modos](#modos) · [Proveedores](#proveedores) · [Instalación](#instalación) · [Privacidad](#privacidad) · [Desarrollo](#desarrollo)

</div>

![Hybrid Search](docs/images/hero.png)

Hybrid Search son dos mitades que solo se hablan a través de archivos:

- Un **plugin de Rune** (`init.js`, `lib/`) que añade la página nativa **Settings › Hybrid Search**: modo, orden de
  proveedores, claves y una búsqueda de prueba.
- Un **componente de servidor** (`server/`) que registra el proveedor de búsqueda `hybrid` —un enrutador ordenado— y
  el proveedor `brave`, y deja `hybrid` como proveedor predeterminado.

El enrutador reutiliza los buscadores integrados de OpenCode vía `ctx.websearch.query`, con sus modos sin clave
cuando los tienen. Añade lo que OpenCode no trae por sí mismo: Brave Search (el enrutador lo llama directamente) y
cuatro extractores de páginas: Firecrawl, Jina Reader, Tavily Extract y TinyFetch.

El propio ajuste `websearch.provider` de OpenCode ya admite `"random"`, que pasa de un proveedor a otro de los que
configuraste con sus propios tiempos de espera ([documentación de búsqueda web de OpenCode](https://opencode.ai/docs/websearch/)).
Hybrid Search no sustituye ese mecanismo ni lo presenta como nuevo: lo que añade este plugin es un orden fijo que
tú eliges, el texto de las páginas de los primeros resultados, Brave y una página de ajustes. Aquí «híbrido»
significa búsqueda más lectura de páginas, no búsqueda por palabras clave más búsqueda vectorial.

- **Sin segundo runtime de búsqueda.** El enrutador delega; nunca se llama a sí mismo.
- **Sin editar archivos a mano.** La página escribe `config.json` en cada cambio y el servidor lo lee en cada
  búsqueda, así que el cambio aplica a la siguiente consulta.
- **Las claves nunca se muestran.** La página las guarda enmascaradas, las escribe por stdin con permisos de solo
  usuario y solo muestra si existe cada clave. Detalle en [PRIVACY.md](PRIVACY.md).

## Recorrido

En la captura anterior, Brave Search devolvió ocho resultados y Firecrawl extrajo el texto de las páginas.

**Settings › Hybrid Search** es una página nativa con seis secciones: **Estado**, **Modo**, **Buscadores, en orden**,
**Extractores, en orden**, **Claves** y **Probar**. Todo se guarda en cuanto lo cambias. Si el componente de servidor
no está instalado, la fila de estado lo dice e indica que lo instales y vuelvas a abrir la página; si está, muestra
«Activo», un resumen de la última búsqueda del enrutador y una fila por cada proveedor o extractor en pausa con
su hora de renovación y un botón **Reintentar ahora**. Si `last.json` registra una búsqueda pero a su `version` le
falta o no coincide con la versión de la página de ajustes, otra fila dice qué versión del componente de servidor
hizo esa búsqueda (o que fue una versión anterior) y cuál es la de esta página, y qué hacer: actualizar el componente
de servidor y reiniciar OpenCode, o ejecutar una búsqueda de prueba si acabas de actualizar. Con la instalación por
paquete se actualizan las dos mitades a la vez; con la instalación por zip o manual, actualiza también la copia del
servidor. No hay aviso cuando no se ha registrado ninguna búsqueda. La página recarga sus datos sola al volver a ella, cuando la
ventana reaparece un rato después (30 segundos o más desde la última carga) o cuando el servidor se reconecta; el botón Actualizar sigue disponible para recargar a mano. El menú **+** del compositor
también incluye **Abrir ajustes de Hybrid Search**, que lleva directo a esta página.

![Buscadores y extractores en orden](docs/images/order.png)

Cada lista se ordena con subir/bajar y se activa o desactiva por fila. El orden es el comportamiento: en los modos de
cadena se prueba la lista de buscadores de arriba abajo hasta que uno devuelve al menos un resultado, y cada URL se
ofrece a los extractores de arriba abajo hasta que uno devuelve texto de la página. Si un proveedor informa que su
saldo o sus créditos se agotaron (HTTP 402, códigos de cuota/créditos), el servidor lo pausa automáticamente hasta la
fecha de renovación que indique (una hora si no indica ninguna; 35 días como máximo). El proveedor pausado conserva su interruptor y su
posición en la lista; mientras tanto responden los siguientes y, al renovarse, se vuelve a probar en su lugar
original.

Los buscadores y los extractores se pausan por separado. El id de pausa de un buscador es su id a secas
(`firecrawl`); el de un extractor es `extract.` más su id (`extract.firecrawl`), así que una búsqueda de Firecrawl en
pausa y un extractor de Firecrawl en pausa pueden aparecer a la vez, cada uno en su fila con su botón
**Reintentar ahora**. La fila de un extractor lo nombra como lector de páginas, por ejemplo **Firecrawl (lectura
de páginas)**. **Reintentar ahora** escribe exactamente el id de pausa que se muestra.

Un proveedor también puede recibir una pausa corta, marcada con `kind: "transient"`: tras un límite de tasa normal
(el `Retry-After` que indique, 60 segundos si no indica ninguno, una hora como máximo), un error de servidor, un
tiempo de espera agotado o un fallo de red (2 minutos), o una clave rechazada (15 minutos). Una pausa corta solo
degrada al proveedor: se prueba al final y nunca bloquea una búsqueda. Los extractores solo se pausan un rato por
límites de tasa y claves rechazadas. Las pausas cortas se leen con palabras más suaves, por ejemplo **Fallo
temporal, se prueba al final hasta 14:32**, y **Reintentar ahora** también funciona con ellas; una entrada sin
`kind` o con un `kind` desconocido se trata como pausa por cuota.

La sección Estado muestra cada pausa con su hora de renovación (y la fecha, si no es hoy). **Reintentar ahora** quita
la pausa, por ejemplo tras recargar tu plan. Guardar o borrar una de las claves propias de este plugin quita las
pausas que usan esa clave —Brave y cada extractor `extract.*` de esa clave—, pero no la del buscador de OpenCode del
mismo nombre. Los proveedores nuevos que OpenCode reporte aparecen en la lista, desactivados, y se guardan con tu
primer cambio. La sección de extractores solo aparece en modo híbrido, con «Páginas a leer» (0–5) y «Máx.
caracteres» por página.

![La sección de claves](docs/images/keys.png)

Las claves de Brave, Firecrawl, Jina, TinyFish y Tavily viven aquí, en campos enmascarados. Cada fila muestra de
dónde sale la clave ahora —**Entorno**, **Archivo** o **Falta**— y nunca el valor. Guardar escribe `secrets.json`
con permisos de solo usuario (ACL restringida a tu usuario en Windows, `chmod 600` en POSIX); borrar solo quita la
copia del archivo, así que una variable de entorno con el mismo nombre sigue ganando. Solo se leen estos cinco nombres
de clave.

![Sección de prueba con el campo de consulta vacío y el botón Test](docs/images/test.png)

Escribe una consulta y pulsa **Probar**. Rune ejecuta una búsqueda a través del proveedor `hybrid` y muestra cuántos resultados volvieron,
cuánto tardó y el título del primero, además del resumen de `last.json` (modo, proveedor usado y extractores que
aportaron). Ese resumen guarda solo ids, tiempos y conteos: nunca la consulta ni una URL.

## Cómo funciona

```
consulta
  |
  v
enrutador "hybrid"  -- lee config.json en cada búsqueda
  |
  +-- modo "single" --> el único proveedor elegido
  |
  +-- modo "fallback" / "hybrid"
        |
        v
      buscadores en orden (brave directo, el resto vía OpenCode)
        |  gana el primero con >= 1 resultado
        v
      resultados (hasta maxResults)
        |
        +-- solo híbrido: las primeras "enrich" URLs -> extractores en orden, por URL
        |              (gana el primer extractor que devuelve texto; si todos fallan, queda el snippet)
        v
      resultados devueltos a OpenCode, con el texto de la página sustituyendo al snippet donde se extrajo
```

- **Brave es local; el resto se delega.** Un id `brave` en la lista de buscadores ejecuta la implementación propia de
  Brave (también registrada como proveedor `brave` independiente); cualquier otro id pasa por
  `ctx.websearch.query({ query, providerID })`, heredando las claves y modos sin clave conectados en OpenCode. El
  enrutador nunca consulta `hybrid`.
- **El contenido se recorta en todas partes.** Tanto el texto extraído como los snippets se limitan a `maxContent`
  caracteres.
- **Vacío no es error.** Si todos los proveedores habilitados responden sin resultados, el enrutador devuelve una
  lista vacía. Solo falla cuando todos los proveedores probados han dado error (o no hay ninguno habilitado), y el
  error nombra ids y motivos, con la consulta y las URLs fuera.
- **Frescura de Brave.** Para consultas que parecen de última hora, titulares o fechas de lanzamiento (términos en
  inglés y español), la llamada a Brave añade un parámetro de frescura `pd`/`pw`/`pm`.
- **El servidor se recarga en caliente** cuando cambian los archivos del componente de servidor. Si la página sigue
  diciendo que el componente no se detecta, reinicia OpenCode y vuelve a abrirla. Cambiar los *ajustes* no necesita
  nada de eso: `config.json` se relee en cada búsqueda.

## Modos

| Modo | Valor en `config.json` | Comportamiento |
| --- | --- | --- |
| Híbrido | `"hybrid"` | Cadena de respaldo para la lista de resultados y, después, las primeras `enrich` URLs se enriquecen con texto de los extractores habilitados, en orden. |
| Cadena de respaldo | `"fallback"` | Buscadores habilitados en orden; gana el primero con al menos un resultado. Sin extracción: solo snippets. |
| Un solo proveedor | `"single"` | Toda búsqueda va al proveedor elegido en la página (cualquiera registrado excepto `hybrid`). |

Valores por defecto (hasta que la página guarda por primera vez, y siempre que falte `config.json` o sea inválido):
modo `hybrid`, proveedor único `exa`, buscadores Brave → Tavily → Exa (habilitados), extractores Firecrawl → Jina
(habilitados), Tavily Extract y TinyFetch (deshabilitados), `enrich` 3, `maxContent` 4000, `timeoutMs` 8000,
`maxResults` 8. Ambas mitades recortan igual: `enrich` 0–5, `maxContent` 500–20000, `timeoutMs` 1000–30000,
`maxResults` 1–10.

## Proveedores

Las variables de entorno ganan a `secrets.json`. Los buscadores integrados no toman ninguna clave de este plugin:
usan lo que hayas conectado en OpenCode.

| Proveedor | Rol | ¿Sin clave propia? | Variable |
| --- | --- | --- | --- |
| Brave (`brave`) | Buscador, implementado por este plugin y también registrado como proveedor propio | No | `BRAVE_SEARCH_API_KEY` |
| Exa (`exa`) | Buscador integrado en OpenCode | Sí — modo sin clave | — (lo gestiona OpenCode) |
| Tavily (`tavily`) | Buscador integrado en OpenCode | Sí — modo sin clave | — (lo gestiona OpenCode) |
| TinyFish (`tinyfish`) | Buscador integrado en OpenCode | Sí — modo sin clave | — (lo gestiona OpenCode) |
| Parallel (`parallel`) | Buscador integrado en OpenCode | Lo gestiona OpenCode | — (lo gestiona OpenCode) |
| Perplexity (`perplexity`) | Buscador integrado en OpenCode, listado solo mientras hay una clave conectada allí; de pago por búsqueda | Lo gestiona OpenCode | — (lo gestiona OpenCode) |
| Firecrawl (`firecrawl`) | Buscador integrado en OpenCode | Lo gestiona OpenCode | — (lo gestiona OpenCode) |
| Claude Agent (`claude-agent`) | Buscador integrado en OpenCode si está conectado | Sin clave: usa tu sesión de Claude Code | — |
| Firecrawl (`firecrawl`) | Extractor: convierte una página a markdown | No | `FIRECRAWL_API_KEY` |
| Jina Reader (`jina`) | Extractor vía `r.jina.ai` | Sí — sin clave, 20 RPM | Opcional: `JINA_API_KEY` |
| Tavily Extract (`tavily`) | Extractor | Sí — modo sin clave | Opcional: `TAVILY_API_KEY` |
| TinyFetch (`tinyfetch`) | Extractor: fetch de TinyFish a markdown | No | `TINYFISH_API_KEY` |

Dos filas comparten nombre a propósito: `firecrawl` y `tavily` pueden ser *buscador* (delegado a OpenCode) y
*extractor* (implementado aquí). Las claves del plugin alimentan los extractores y la búsqueda Brave; el id de
buscador integrado del mismo nombre sigue usando la conexión de OpenCode. Los valores por defecto permiten probar sin
ninguna clave: pon Exa (o Tavily) primero, o usa el modo de un solo proveedor con Exa.

## Archivos compartidos

Las dos mitades se encuentran en una carpeta —`%USERPROFILE%\.config\opencode\hybrid-search\` en Windows,
`~/.config/opencode/hybrid-search/` en sistemas POSIX, o `$HYBRID_SEARCH_DIR` si está definida—:

| Archivo | Lo escribe | Contenido |
| --- | --- | --- |
| `config.json` | La página de ajustes (escritura atómica con un archivo temporal) | `version`, `mode`, `single`, listas ordenadas `search`/`extract` de `{id, enabled}`, `enrich`, `maxContent`, `timeoutMs`, `maxResults` |
| `secrets.json` | La página de ajustes (valor por stdin, permisos de solo usuario) | Hasta cinco claves: `BRAVE_SEARCH_API_KEY`, `FIRECRAWL_API_KEY`, `JINA_API_KEY`, `TINYFISH_API_KEY`, `TAVILY_API_KEY` |
| `last.json` | El servidor, tras cada búsqueda del enrutador | `version` (la versión del componente de servidor), `at`, `mode`, `query_chars`, `ms`, `search.used`/`search.tried` (más `search.paused` si se saltó un buscador, con `kind: "transient"` en una pausa corta), conteos `extract` (ids de extractor a secas), `results`, `error` y `cooldowns` (ids de pausa, `until`, `kind` si es transitoria, códigos de motivo) — nunca la consulta ni URLs |
| `cooldowns.json` | El servidor, cuando se pausa un proveedor o extractor (cuota o créditos agotados, o una pausa corta) | `providers` con clave de id de pausa —id de buscador a secas o `extract.` + id de extractor— con `until` (marca de tiempo), `kind: "transient"` en una pausa corta (las de cuota no llevan `kind`), un código corto de motivo, estado HTTP, `recordedAt` y, para las claves propias del plugin, un hash corto con sal que indica si la clave cambió — sin consulta, sin URLs y sin claves |
| `retry.json` | La página de ajustes, al pulsar **Reintentar ahora** o guardar/borrar una clave que usa un proveedor o extractor en pausa | Ids de pausa (id de buscador a secas, o `extract.` + id de extractor) con el momento en que se quitó su pausa |

## Instalación

**Requisitos:** OpenCode Rune en el contrato `1.22` (`plugin.toml`); OpenCode Desktop para la página de ajustes;
Node.js solo para las pruebas. Probado en vivo con Rune `0.0.0-dev-1441`.

Un solo paquete incluye las dos mitades —la página de ajustes de Rune y el componente de servidor de OpenCode (el
enrutador `hybrid` y el proveedor `brave`)—, así que un solo comando instala ambas:

```sh
opencode plugin add github:anak1n-twelf/Rune-Hybrid-Search#main
```

Con `#main`, OpenCode Desktop busca actualizaciones al arrancar y cada 24 h, instala la nueva versión y la recarga.
Sin `#main`, ejecuta `opencode plugin update` para actualizar. Reinicia OpenCode una vez tras la primera instalación
para que cargue el nuevo componente de servidor.

En el primer arranque OpenCode Desktop te pide confirmar el plugin y sus capacidades declaradas (`process`,
`server-write`). Después, **Settings › Extensions › Plugins** muestra Hybrid Search en On: el interruptor activa o
desactiva la parte de escritorio y **Reload** lo vuelve a cargar tras un fallo.

Si `%USERPROFILE%\.config\opencode\opencode.json` u `opencode.jsonc` fija `"websearch"` en un proveedor distinto de
`"hybrid"`, cambia ese valor a `"hybrid"` o quita la clave: si no, tu elección explícita gana al enrutador. Los
instaladores de abajo solo avisan; nunca editan tu configuración. Luego abre **Settings › Hybrid Search**, elige modo
y orden, añade claves solo para los proveedores que las necesiten y ejecuta una búsqueda de prueba.

### Pasar de la instalación por zip o manual

El paquete ya incluye el componente de servidor. Si sigue habiendo una copia manual antigua, gana la copia local
antigua: el servidor sigue funcionando desde `%USERPROFILE%\.config\opencode\plugins\hybrid-search`, la carpeta
antigua de Rune sigue activa y la entrada del paquete queda marcada como fallida con `Duplicate plugin ID:
hybrid-search`, así que su mitad de Rune no se carga. **Settings › Extensions › Plugins** muestra entonces dos filas
`hybrid-search` en Available to all projects, y el plugin cargado es la copia local (Dev, con la ruta local). Quita
primero las dos mitades antiguas:

1. Quita la mitad de Rune: borra `%APPDATA%\rune-opencode\plugins\hybrid-search`, o deja de pasar su carpeta a
   `--plugin-dir`.
2. Quita la copia antigua del servidor: borra `%USERPROFILE%\.config\opencode\plugins\hybrid-search`.
3. Ejecuta `opencode plugin add github:anak1n-twelf/Rune-Hybrid-Search#main` y reinicia OpenCode una vez.

Tus ajustes, claves e historial de búsqueda viven en `~/.config/opencode/hybrid-search/` (Windows:
`%USERPROFILE%\.config\opencode\hybrid-search\`) y no se tocan. No ejecutes `tools/install.ps1`, `tools/install.sh`
ni `dev/update.ps1` junto a una instalación por paquete: se detienen con un mensaje cuando el `opencode.json` u
`opencode.jsonc` global tiene una entrada de paquete activa de este plugin; las entradas comentadas y otros plugins no
los bloquean.

### Alternativa manual (instalación por zip)

Los instaladores sin conexión copian las dos mitades a mano desde un checkout o un zip de release extraído. Son solo
para instalaciones por zip y se detienen cuando el `opencode.json` u `opencode.jsonc` global tiene una entrada de
paquete activa de este plugin.

**Windows**

1. Copia `hybrid-search/` a `%APPDATA%\rune-opencode\plugins\hybrid-search`, **o** arranca Rune con `--plugin-dir`
   apuntando a la carpeta que lo contiene. Nunca ambas.
2. Copia `server/index.ts`, `server/core.js` y `server/package.json` a
   `%USERPROFILE%\.config\opencode\plugins\hybrid-search\` (crea la carpeta).
3. Si quieres, ejecuta el instalador en lugar de los pasos 1–2; después recarga el plugin de Rune (**Settings ›
   Extensions › Plugins › Hybrid Search › Reload**) o reinicia Rune, reinicia OpenCode y revisa la clave `"websearch"`
   como arriba:

```powershell
powershell -ExecutionPolicy Bypass -File hybrid-search/tools/install.ps1
```

**macOS y Linux**

```sh
sh hybrid-search/tools/install.sh
sh hybrid-search/tools/install.sh /ruta/a/tus/plugins/de/rune
```

Copia `hybrid-search/` a `<esa carpeta>/hybrid-search/` y `server/*` a `~/.config/opencode/plugins/hybrid-search/`. O
arranca Rune con `--plugin-dir` apuntando a la carpeta que contiene `hybrid-search/` (nunca ambas) y copia tú mismo
los tres archivos del servidor. Después recarga/reinicia y aplica la misma comprobación de `"websearch"` a
`~/.config/opencode/opencode.json` / `opencode.jsonc`.

No copies ninguna de las dos mitades en el directorio de la aplicación.

## Instalar con un agente

Copia este prompt en OpenCode (o en cualquier agente con acceso a shell). GitHub añade un botón de copiar al bloque.

```text
Instala el plugin Hybrid Search para OpenCode Rune en esta máquina.

1. Antes, comprueba si hay copias antiguas por zip o manuales: %APPDATA%\rune-opencode\plugins\hybrid-search en
   Windows, y ~/.config/opencode/plugins/hybrid-search. Si alguna ruta existe, para y avísame: si es un junction o
   punto de reparseo, es un checkout de desarrollo (debo actualizarlo con git); si no, es una copia antigua por
   zip/manual que hay que borrar primero, o OpenCode rechazará el segundo servidor con "Duplicate plugin ID". No
   borres ni reemplaces nada tú mismo.
2. Ejecuta: opencode plugin add github:anak1n-twelf/Rune-Hybrid-Search#main
3. No toques otros plugins ni el resto de ~/.config/opencode, y no edites opencode.json ni opencode.jsonc. Si alguno
   fija "websearch" en un proveedor distinto de "hybrid", avísame para que lo cambie a "hybrid" o quite la clave.
4. No toques ~/.config/opencode/hybrid-search (ajustes, claves, last.json). No escribas ninguna clave API. No
   ejecutes tools/install.ps1, tools/install.sh ni dev/update.ps1: son la alternativa zip.
5. Dime el resultado y que recargue en Settings > Extensions > Plugins (o reinicie OpenCode/Rune), que confirme el
   aviso de confianza si OpenCode Desktop lo muestra y que compruebe que Hybrid Search está en On.

Si algo falla, para y muéstrame el error.
```

El agente necesita acceso a la red y no necesita admin. No toca tus ajustes, claves ni historial de búsqueda.

## Actualización

Con `#main`, OpenCode Desktop busca actualizaciones al arrancar y cada 24 h, instala una versión nueva y la recarga;
si la nueva versión no carga, la anterior sigue funcionando y se queda instalada. Sin `#main`, ejecuta
`opencode plugin update` (`opencode plugin check` informa primero de lo que está desactualizado).

Tus ajustes, claves e historial (`config.json`, `secrets.json`, `last.json`, `cooldowns.json`, `retry.json`) viven en
`~/.config/opencode/hybrid-search/` (Windows: `%USERPROFILE%\.config\opencode\hybrid-search\`), fuera de la carpeta
de caché del paquete, así que las actualizaciones los conservan.

Solo para instalaciones por zip o manuales: desde un checkout ejecuta

```powershell
powershell -ExecutionPolicy Bypass -File dev/update.ps1 -Check
powershell -ExecutionPolicy Bypass -File dev/update.ps1
```

Descarga la última release, guarda una copia de ambas carpetas instaladas en
`%APPDATA%\rune-opencode\plugin-backups`, las sustituye e indica el paso de recarga. Se niega a reemplazar un
junction: ese checkout se actualiza con git. Volver a ejecutar `hybrid-search/tools/install.ps1` desde el checkout o
zip nuevo también funciona. `dev/update.ps1` no actualiza una instalación por paquete; no lo uses junto a
`opencode plugin add`.

## Desinstalar y volver atrás

Instalación por paquete: ejecuta `opencode plugin remove github:anak1n-twelf/Rune-Hybrid-Search#main` (el destino que
muestra `opencode plugin list`) y reinicia OpenCode. Si fijaste `"websearch"` en `"hybrid"` en
`opencode.json`/`opencode.jsonc` por este plugin, quita esa clave o vuelve a poner tu proveedor anterior.

Instalación por zip o manual:

1. Quita la mitad de Rune: borra `%APPDATA%\rune-opencode\plugins\hybrid-search`, o deja de pasar su carpeta a
   `--plugin-dir`.
2. Quita la mitad del servidor: borra `%USERPROFILE%\.config\opencode\plugins\hybrid-search`.
3. Quita la clave `"websearch"` como arriba.
4. Recarga o reinicia Rune/OpenCode.

La carpeta compartida (`hybrid-search/` bajo la configuración de OpenCode: `config.json`, `secrets.json`, `last.json`,
`cooldowns.json`, `retry.json`) queda intacta a propósito, para que reinstalar después conserve tu modo, tu orden y tus
claves. Bórrala tú mismo solo si quieres que eso también desaparezca: `secrets.json` guarda tus claves, así que
borrarlo significa volver a escribirlas.

Para volver atrás, quita primero el paquete e instala el zip de la versión anterior (o restaura la copia que
guardaron el actualizador o el prompt de agente en `%APPDATA%\rune-opencode\plugin-backups`) y recarga.

## Compatibilidad

- **Contrato `1.22`** (`plugin.toml`, id `hybrid-search`, versión `0.5.0`). La mitad de Rune es un plugin de ventana
  en JavaScript (CommonJS): `plugin.defineWindow`, página de ajustes nativa, nada async en el render.
- **Windows y POSIX.** La página de ajustes escribe sus archivos a través del servicio Process del host (PowerShell
  en Windows, `sh` en el resto); el servidor resuelve la carpeta compartida como
  `~/.config/opencode/hybrid-search/` en todas las plataformas (respetando `$HYBRID_SEARCH_DIR`). Los instaladores
  cubren Windows y macOS/Linux.
- **Probado en vivo** con Rune `0.0.0-dev-1441` (13-dic-2026): híbrido Brave + Firecrawl, 8 resultados en 3,8 s;
  cadena de respaldo con Tavily sin clave, 1,2 s; un solo proveedor Exa sin clave, 0,5 s; híbrido Exa + Jina sin clave,
  6,3 s.

## Privacidad

La consulta va a los buscadores que hayas habilitado y, en modo híbrido, las URLs de los resultados van a tus
extractores habilitados. En local, `config.json` no guarda secretos, `secrets.json` se escribe con permisos de solo
usuario y nunca se muestra, y `last.json` no contiene ni la consulta ni URLs: solo ids, tiempos, longitudes y
conteos. No hay telemetría. Detalle completo: [PRIVACY.md](PRIVACY.md).

## Desarrollo

| Ruta | Qué es |
| --- | --- |
| `plugin.toml` | Manifiesto: id `hybrid-search`, versión `0.5.0`, contrato `1.22` |
| `init.js` | Entrada de la mitad de ventana: registra la página de ajustes |
| `lib/model.js` | Modelo puro: normalización de la configuración, movimientos de listas, nombres de clave, resumen de `last.json` |
| `lib/files.js` | E/S de archivos a través del servicio Process del host (PowerShell en Windows, `sh` en POSIX); las claves solo viajan por stdin |
| `lib/settings.js` | La página de ajustes: estado, modo, listas ordenadas, claves, búsqueda de prueba |
| `locales/` | Textos en inglés y español; añade cada clave nueva a ambos archivos |
| `server/index.ts` | Plugin del servidor: registra `hybrid` y `brave` y deja `hybrid` como proveedor predeterminado |
| `server/core.js` | Enrutador, búsqueda Brave, los cuatro extractores y el manejo de configuración, claves y `last.json` |
| `server/package.json` | Paquete del componente de servidor (import de `@opencode/plugin`) |
| `tools/install.ps1` · `tools/install.sh` | Instaladores sin red desde un checkout o zip (ver Instalación) |
| `test/` | `server.test.js`, `model-sync.test.js`, `ui.test.js`, `settings.test.js`: red y servicios del host simulados; `files.test.js`, `install.test.js`: los scripts reales sobre carpetas desechables; `icons.test.js` |
| `docs/images/` | Las capturas de este README |

No hay paso de build. Ejecuta las pruebas desde la raíz del repo:

```powershell
node --test "hybrid-search/test/*.test.js"
node hybrid-search/test/ui.test.js
```

Usan fetch y servicios del host simulados: sin red real, sin tocar tu home real (las pruebas del servidor apuntan
`HYBRID_SEARCH_DIR` a una carpeta que crean) y sin claves reales. El modelo de la UI y el servidor deben normalizar
`config.json` igual: `test/model-sync.test.js` lo garantiza.

Para cargar la mitad de Rune en una instancia aislada desde la raíz del repo:

```powershell
powershell -ExecutionPolicy Bypass -File dev/check.ps1 -Only hybrid-search -Root "$env:TEMP\rune-hybrid-search-check"
```

Usa un `-Root` distinto por ejecución y no lo lances desde dentro de la app que estás usando. En cualquier shell
POSIX, `sh dev/check.sh` ejecuta la suite y verifica el manifiesto y los archivos sin lanzar Rune.

## Licencia

MIT. Ver [`LICENSE`](LICENSE).
