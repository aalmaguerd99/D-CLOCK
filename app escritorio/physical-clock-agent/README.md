# Agente local de checador físico — D-CLOCK (dev)

Esta carpeta es el código fuente del agente. El cliente final **no** usa esto
directamente — descarga un zip ya armado (botón "Descargar agente" en
Configuración → Checadores físicos de D-CLOCK), que trae `DClockAgent.exe`
(el agente empacado, sin necesidad de Node.js) + su `config.json` ya relleno.

Úsalo cuando la base de datos del checador (SQL Server, ej. MorphoManager/IDEMIA)
está en una red privada que el servidor de D-CLOCK no puede alcanzar (ej. D-CLOCK
en un VPS y la BD en la LAN de la oficina). El agente corre **dentro** de esa red,
lee la BD y empuja los registros nuevos a D-CLOCK por HTTPS — conexión saliente,
no requiere abrir ningún puerto ni exponer el SQL Server a internet.

## Compilar el .exe

```
npm install
npm run build
```

Genera `dist/DClockAgent.exe` (usa `@yao-pkg/pkg`, target `node22-win-x64`).
El servidor (`server/local.js`, endpoint `/api/admin/physical-sources/:id/agent-package`)
lee ese archivo para armar el zip que se descarga desde el panel — hay que
compilarlo aquí antes de `npm run dist` en `app escritorio/` para que quede
incluido en el build del desktop.

## Qué hace el .exe en la PC del cliente

1. Primera vez (doble clic, sin `config.json.sql` lleno): pide por consola los
   datos del SQL Server del checador, los guarda en `config.json`, se registra
   solo en el **Programador de tareas de Windows** (`schtasks`, cada N minutos)
   y hace una primera sincronizada.
2. El Programador de tareas lo vuelve a llamar con `DClockAgent.exe --task`
   (sin preguntas, sin pausa) cada N minutos — ahí solo sincroniza.
3. Doble clic de nuevo (sin `--task`) después de instalado: hace una
   sincronizada de prueba y muestra el resultado antes de cerrarse.
4. `DClockAgent.exe --uninstall`: quita la tarea programada.

## Probar en local sin empacar

```
node agent.js
```

Usa `config.json` (copia `config.example.json`) igual que el exe.

## Diagnóstico

- Error de conexión SQL → revisa host/puerto/usuario/contraseña en
  `config.json`, y que esa PC sí pueda alcanzar el SQL Server (misma red).
- Error 401 `token_invalido` → el `agent_token` no coincide; vuelve a descargar
  el zip, o regenera el token en D-CLOCK y edita `config.json` a mano.
- Error 404 `fuente_no_encontrada` → el `source_id` no existe o la fuente no
  está en modo "Agente local".
