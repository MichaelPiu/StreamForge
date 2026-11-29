# Audio Engine

## Libreria

- **StreamForge Synth (16 suoni originali)**: airhorn, bonk, boing, pop, ding, whoosh,
  explosion, laser, coin, drumroll, tada, buzzer, heartbeat, sparkle, riser, thud. Generati con
  la Web Audio API nel momento della riproduzione: nessun file, nessun diritto di terzi.
- **Suoni caricati**: MP3, OGG/Opus, WAV, M4A (tipo verificato dal contenuto), organizzati in
  **pacchetti** (sound pack).

## Riproduzione

Avviene nella Browser Source di OBS. Per ogni suono: volume, ritardo (sincronizzazione con la
GIF), fade in e fade out. Un effetto può avere più suoni (uno a caso, in sequenza o tutti) o
nessuno; un effetto può essere solo audio. Un compressore limita i picchi dei suoni sintetizzati.

## Mixer

Effetti interattivi → Player: **generale**, **effetti**, **alert** e **limite massimo** (0–100).
Il volume finale = volume del suono × generale × categoria, mai oltre il limite. Il mixer si
applica subito alle Browser Source collegate. Sub-action “Volume generale effetti”.

## Browser e anteprima

Nell'editor e nella libreria l'audio parte **solo dopo un clic** (“Attiva audio anteprima”), per
le regole dei browser. In OBS la Browser Source può riprodurre audio senza interazione.

## Musica

La libreria predefinita non contiene musica. Usa solo file di cui hai i diritti.
