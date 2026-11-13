# Unísono

Escuchar lo que sale de Ableton en otra compu **al mismo tiempo, sincronizado al
milisegundo**, por wifi o por internet, con calidad de estudio (PCM 24 bits, sin
compresión).

Tiene tres partes:

| Parte | Qué hace |
|---|---|
| **Plugin VST3** (`Unisono`) | Va en el Master de Ableton. Manda el audio al servidor y devuelve a Ableton el mismo audio retrasado *D* ms: el mismo delay con el que lo van a tocar los demás. |
| **Servidor** (`bin/unisono-servidor`) | Corre en la misma Mac que Ableton. Reparte el audio a los navegadores por WebRTC (directo, P2P) o, si no se puede, por WebSocket. Sirve la página. |
| **Página web** | La abre quien escucha. Toca cada muestra en el instante exacto, con un analizador de espectro estilo Pro-Q. |

---

## Uso rápido (misma red wifi)

**En tu Mac (la de Ableton):**

1. Doble clic en **`Unisono Servidor.command`**. La primera vez compila e
   instala el plugin (un par de minutos). Queda una ventana de Terminal con las
   direcciones y un QR. Si macOS pregunta si permitís conexiones entrantes,
   poné **Permitir**.
2. En Ableton, arrastrá **Unisono** (Plug-ins → Kevin) al **Master**.
   La ventana del plugin dice «servidor conectado» y muestra las direcciones.
   *(Si no aparece: Preferencias → Plug-ins → activá «Use VST3 Plug-in System
   Folders» y «Rescan».)*

**En la otra compu:**

1. Abrir la dirección **Wifi** que muestra el plugin (algo como
   `https://192.168.1.50:4748`). Hacé clic en la dirección en el plugin y se copia.
2. La primera vez el navegador avisa por el certificado → **Avanzado →
   Continuar**. (Para que no avise más, ver «Certificado» abajo.)
3. **Escuchar**. Listo.

Para que suene exacto con los parlantes de Ableton, una vez por compu:

4. Con las dos compus sonando cerca, **Calibrar con el micrófono**. El plugin
   reemplaza la música por unos clicks unos segundos, la página mide la
   diferencia y corrige el «Ajuste fino» sola (queda guardado en ese navegador).

## Por internet (cuando estás en tu departamento)

Doble clic en **`Unisono por Internet.command`** en vez del otro (hace falta
`brew install cloudflared` una vez). Aparece una dirección
`https://….trycloudflare.com` en la Terminal y en el plugin: esa es la que se
comparte. No hace falta cuenta ni abrir puertos del router.

- La página y la señalización pasan por el túnel de Cloudflare.
- **El audio va directo** entre las dos compus (WebRTC atravesando los routers
  con STUN) siempre que se pueda; si los routers no lo permiten, pasa por el
  túnel. La página muestra cuál: «Directo (P2P)» o «Vía servidor».
- El delay automático se acomoda solo a la red (por internet suele quedar en
  150–300 ms).
- La dirección cambia cada vez que abrís el túnel, salvo que armes una fija
  (abajo).

**Dirección fija (con un dominio propio en Cloudflare)**, una sola vez:

```
cloudflared tunnel login
cloudflared tunnel create unisono
cloudflared tunnel route dns unisono unisono.tudominio.com
echo "unisono unisono.tudominio.com" > ~/Library/Application\ Support/Unisono/tunel
```

Desde ahí, `Unisono por Internet.command` publica siempre en esa dirección.
Borrando el archivo `tunel` vuelve a la dirección al azar.

## El plugin

- **Delay / Auto**: con *Auto*, el servidor elige el delay más chico que no
  corta para nadie: lo sube enseguida si alguien está justo o tiene un corte,
  y lo baja después de un minuto con margen de sobra. Cada cambio se escucha
  como un saltito (con crossfade), por eso cambia poco. Sin *Auto* se usa el
  valor del slider.
- **Ajuste fino**: corre la hora de *todos* los oyentes respecto de Ableton
  (cada oyente tiene además su propio ajuste en la página).
- **En Ableton**: *Sincronizado* (Ableton suena con el delay, como el resto),
  *Directo* (sin delay, para producir; los demás quedan atrasados) o
  *Silencio* (si preferís escuchar desde la página).
- **Clicks de prueba**: un click por segundo, 1100 Hz en Ableton y 2900 Hz en
  los navegadores. Si están en sincronía suenan como uno solo. La calibración
  de la página los prende sola.
- Abajo: oyentes conectados (P2P o vía servidor, ida y vuelta, margen, cortes)
  y la latencia de salida estimada.

Va mejor en el **Master** (en un track suelto el resto de la mezcla no queda
retrasado). Si hay dos Unísono transmitiendo, se escucha el primero.

## La página

- **Analizador**: eje logarítmico 20 Hz–20 kHz, inclinación de 4,5 dB/oct
  como Pro-Q, retención de picos, medidores de salida; *Curva* o *Barras*.
  Pasando el mouse muestra frecuencia, nota y nivel. Lo que dibuja está
  atrasado lo mismo que la salida, así coincide con lo que se escucha.
  Anda apenas se abre la página, sin apretar **Escuchar** (igual que Luces):
  ahí dibuja el audio que llega por la red, en el punto que estaría sonando.
- **Sincronía**: delay, error (lo que el reproductor está corrigiendo),
  margen (con cuánta anticipación llegan los paquetes), red, latencia de
  salida de esa compu, cortes y paquetes recuperados. El gráfico muestra los
  últimos 90 s.
- **Ajuste fino**: ±1 / ±10 ms o el slider. «Calibrar con el micrófono» lo
  hace sola.

- **Tema que suena**: abajo a la izquierda, título, artista y tapa (estilo
  Shazam), con link al tema. Si no lo conoce dice «Desconocido»; en silencio
  no muestra nada.

### Cómo sabe qué tema es

El servidor (`crates/server/src/tema.rs`) toma cada ~25 s los últimos 10 s
de audio, calcula su huella ahí mismo y le pregunta a Shazam por esa huella
(unos pocos KB; el audio no sale de la compu). Solo consulta si hay alguien
con la página abierta y no hay silencio. No usa cuenta ni clave.

- No es un servicio oficial de Shazam (la huella y el pedido son un port de
  [SongRec](https://github.com/marin-m/SongRec), GPL-3.0): si Shazam lo
  cambia, deja de reconocer y el resto sigue igual.
- Con música que no conoce, Shazam a veces devuelve un tema parecido
  «acelerado» o «corrido de tono». Por eso una coincidencia exacta se muestra
  enseguida y una no exacta recién cuando sale dos veces seguidas (un tema
  conocido tocado a otra velocidad tarda un poco más en aparecer).
- Al cambiar de tema, el anterior puede quedar hasta medio minuto.
- `--sin-tema` lo apaga. `bin/unisono-servidor --reconocer tema.wav` prueba
  el reconocimiento con un archivo.

## Luces

En la página, **Luces** (al lado de Curva y Barras; es la vista con la que
arranca la primera vez) muestra un show que sigue
el ritmo de lo que está sonando. Funciona aunque esa compu no esté
reproduciendo (por ejemplo, para mirarlo mientras escuchás desde Ableton) y
con ⛶ ocupa toda la pantalla (en el celu, toda la ventana: dejalo apoyado y
es una lámpara).

- **Tempo y compás**: arriba a la derecha, BPM y los tiempos del compás
  (4/4 o 3/4, lo detecta solo).
- **Anillo de frecuencias**: cada mitad va de graves (arriba) a agudos
  (abajo), 128 bandas por lado; la izquierda es el canal izquierdo y la
  derecha el derecho, así que con una mezcla mono queda simétrico y lo
  estéreo se ve como diferencia entre las dos mitades.
- **Mono y estéreo**: lo que está al centro de la mezcla enciende el
  núcleo; lo que está a los costados ilumina los bordes de la pantalla y
  abre los haces y las chispas hacia los lados.
- **Bombo** → late el núcleo y los haces; **caja/palmas** → un barrido de
  luz; **hi-hats** → chispas; cada **beat** abre una onda.
- **Estados**: *Calma* (se apaga y se enfría), *Groove*, *Subiendo* (las
  chispas y los haces aceleran) y *Drop* (todo a fondo, haces más anchos).
- **Secciones**: en cada drop, golpe fuerte o cambio de parte del tema
  cambia la paleta con un destello; los cambios caen en el 1 del compás (o
  justo en el golpe, en un drop).
- **Destellos**: flashes blancos en los drops, como mucho uno cada dos
  beats. Viene prendido; si alguien es sensible a las luces intermitentes,
  se apaga con **Destellos**.

Cómo detecta el ritmo (`web/ritmo.js`): analiza el audio apenas llega, que
es *antes* de que suene (el margen del delay), así que cada golpe se conoce
antes de oírse y el destello cae justo.

- Golpes: flujo espectral con filtro de máximos (SuperFlux) para medios y
  agudos, y envolvente de graves en el tiempo para el bombo.
- Tempo: autocorrelación de 12 s para el tempo grueso; cada segundo, un
  peine sobre 8–12 s de golpes busca juntos el tempo fino y la fase. Entre
  tempos emparentados (½, 2, ¾, 4/3) decide la *consistencia métrica*: con
  el tempo correcto el bombo cae siempre en la misma fase del beat.
- Compás: cambio de armonía en el 1 y caja en 2 y 4; 3/4 solo si es claro.
  Un drop le enseña dónde está el 1.
- Estados: los manda el sub y el volumen relativos al tema y su tendencia.
  Drop = sub y volumen arriba y estables (o un golpe grande donde entran el
  sub y todo); subiendo = aumento sostenido de 8 compases o redoble; calma =
  abajo; si se va la batería, se sale del drop.

Probado con `node tests/ritmo.test.mjs` (tempo ±0,2 BPM y beats a ±3 ms del
bombo de 92 a 174 BPM, vals en 3/4, drop en el instante exacto) y con un tema
real de Skrillex grabado del stream: tempo correcto (107 BPM, con
semicorcheas que a otros detectores los llevan a 143), 100 % de los beats a
±25 ms de la grilla y los drops, la subida y los breaks donde van.

En la vista de espectro, **Estéreo** suma la curva Side (lo que está solo a
los costados), un goniómetro y la correlación: si la correlación se va a
negativo, hay cosas que se cancelan al escuchar en mono (un celular, un
parlante bluetooth).

## Ver una película: la extensión de Chrome

Si el sonido de Chrome pasa por Ableton (y por Unísono), llega *D* ms después
que la imagen. La extensión de `extension/` retrasa el video de la página lo
mismo, sola: le pregunta al servidor (`http://127.0.0.1:4747/sync`) qué delay
se está aplicando y lo sigue cuando cambia, así que el plugin puede quedar en
*Auto*.

**Instalarla (una vez):** en Chrome, `chrome://extensions` → activar **Modo
de desarrollador** → **Cargar descomprimida** → elegir la carpeta
`extension`. Si se cambia el código, **↻** en esa misma página.

- Retrasa todo `<video>` que tenga sonido (los que están en silencio no), en
  cualquier página, y los subtítulos: los que el reproductor dibuja en HTML
  y los del navegador. No hace falta correrlos a mano en el reproductor.
- El ícono muestra el retraso. En el popup: **Automático** (sigue a Unísono),
  **Fijo** (un valor a mano, sin Unísono) o **Apagado**, y un **Ajuste fino**
  por si la imagen queda un poco antes o después del sonido (la entrada de
  Ableton tiene una latencia que no se puede medir desde afuera).
- Retraso = delay de Unísono + latencia de salida de Ableton + un buffer de
  entrada + ajuste fino.
- No funciona con video protegido (Netflix y similares: los cuadros salen
  negros, la extensión los deja como están) ni si el reproductor pone en
  pantalla completa el `<video>` solo en vez de su contenedor.

## Certificado (para que el navegador no avise)

El navegador solo deja usar el reproductor de alta calidad y el micrófono en
páginas seguras (HTTPS). El servidor crea su propio certificado. Para
instalarlo en la otra Mac, una sola vez:

1. Abrir `https://<la dirección wifi>/unisono-ca.crt` y abrir el archivo bajado.
2. En «Acceso a Llaveros», buscar **Unisono CA local** → doble clic →
   **Confiar** → «Al usar este certificado: **Confiar siempre**».

Por el túnel de internet no hace falta: Cloudflare ya tiene certificado válido.

## Cómo se logra la sincronía

1. El plugin anota la hora (reloj monotónico de la Mac) de cada bloque que
   procesa y ajusta una recta muestra→hora (regresión de 30 s para la
   velocidad real de la placa, envolvente inferior de 3 s para la ordenada),
   y le suma la latencia de salida que reporta CoreAudio. Cada paquete lleva
   entonces *pts*: la hora a la que esa muestra sale por los parlantes de
   Ableton sin delay, y *D*.
2. El plugin retrasa la salida de Ableton exactamente *D*.
3. Cada navegador mide su diferencia con el reloj de la Mac con pings
   (se queda con los de menor ida y vuelta) y sabe cuándo sale por su parlante
   cada muestra de su placa (`getOutputTimestamp`). Con eso arma una recta
   «frame de salida → muestra del stream» para tocar cada muestra en
   *pts + D + ajuste*.
4. El reproductor (AudioWorklet) corrige la deriva entre las placas cambiando
   la velocidad de lectura unas ppm (control PI, máximo ±0,15 %, inaudible)
   con un remuestreador sinc de 32 taps. Si el error pasa 10 ms, salta con
   crossfade.
5. Lo que no se puede medir (cuánto tarda de verdad cada parlante) lo mide la
   calibración con el micrófono.

Medido en esta Mac: error del reproductor ≈ 0,01–0,1 ms en régimen; la
calibración mide la diferencia acústica con ±0,1 ms.

**Red**: audio PCM 24 bits (≈2,3 Mbit/s estéreo a 48 kHz) en paquetes de
~4 ms que entran en un solo datagrama. Por WebRTC va sin retransmisiones
automáticas; si se pierde un paquete, la página lo pide (NACK) mientras
todavía esté a tiempo. Con `--16` se manda en 16 bits con dither (la mitad).

## Si algo no anda

| Síntoma | Qué hacer |
|---|---|
| El plugin dice «servidor apagado» | Abrir `Unisono Servidor.command`. |
| La página dice «plugin no encontrado» | El plugin no está en ningún track, o Ableton no está procesando (motor de audio apagado). |
| «Vía servidor» en vez de «Directo» en la misma red | Revisar el firewall de macOS (permitir `unisono-servidor`). Igual funciona. |
| Cortes seguidos | Con *Auto* el delay sube solo. Wifi con mucha interferencia: acercarse al router o usar cable. |
| Eco entre las dos compus | Calibrar con el micrófono (o Ajuste fino a mano). Con auriculares Bluetooth la latencia que reporta el sistema suele no ser exacta: la calibración lo corrige. |
| La calibración no escucha los clicks | Subir el volumen; si alguien usa auriculares, acercarlos al micrófono de la compu que calibra. |

## Para desarrollar

```
crates/proto    reloj común, formato de paquetes, modelo de tiempo, emisor del plugin
crates/plugin   plugin VST3/CLAP (nih-plug + egui)
crates/server   servidor (tokio + axum + str0m)
crates/fuente   fuente de prueba: hace de plugin sin Ableton
web/            página (se compila dentro del servidor)
extension/      extensión de Chrome que retrasa el video (ver arriba)
tests/          pruebas de la página (detector de ritmo)
```

- `./scripts/instalar.sh` compila todo e instala el plugin.
- `cargo test` corre las pruebas (modelo de tiempo, paquetes, delay automático,
  STUN, línea de delay…).
- `UNISONO_WEB=$PWD/web bin/unisono-servidor` sirve la página desde la carpeta
  (para tocar el HTML/JS sin recompilar).
- `bin/unisono-fuente` (música sintética), `--tema` (con intro, subida,
  drop y break), `--clicks`, o `--wav tema.wav`: manda audio como si fuera
  el plugin.
- `--puertos N` en el servidor y `--puerto N+2` en la fuente levantan una
  copia de prueba sin tocar la que está sonando.
- `node tests/ritmo.test.mjs` prueba el detector de ritmo.
- `node tools/grabar.mjs 180 tema.wav` graba lo que transmite el servidor
  (sin reproducirlo) y `node tools/analizar.mjs tema.wav` muestra qué
  detecta en cada momento.
- En la consola del navegador, `unisono` tiene todo el estado.

Puertos: 4747 HTTP (esta compu y túnel), 4748 HTTPS (red), 4749 UDP local
(plugin → servidor), 4750 UDP (WebRTC). Los datos del servidor (certificados)
quedan en `~/Library/Application Support/Unisono`.
