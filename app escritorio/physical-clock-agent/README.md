# Agente local de checador físico — D-CLOCK

Úsalo cuando la base de datos del checador (SQL Server, ej. MorphoManager/IDEMIA)
está en una red privada que el servidor de D-CLOCK no puede alcanzar (ej. D-CLOCK
en un VPS y la BD en la LAN de la oficina). El agente corre **dentro** de esa red,
lee la BD y empuja los registros nuevos a D-CLOCK por HTTPS — conexión saliente,
no requiere abrir ningún puerto ni exponer el SQL Server a internet.

## Requisitos

- Node.js 18 o superior, en una máquina de la misma red que el SQL Server.
- En D-CLOCK: la fuente creada en **Configuración → Checadores físicos** con
  modo "Agente local", de donde se copia el `source_id` y el `agent_token`.

## Instalación

```
npm install
copy config.example.json config.json
```

Edita `config.json`:

- `dclock_url`: la URL de tu servidor D-CLOCK (la misma que usas para entrar al panel).
- `source_id` y `agent_token`: los que te dio D-CLOCK al crear la fuente.
- `sql`: host, puerto, base de datos, usuario y contraseña del SQL Server del checador.
  Estas credenciales **solo viven aquí**, nunca se mandan a D-CLOCK.

Prueba manualmente:

```
node agent.js
```

Si todo está bien verás algo como:

```
[agent] pidiendo configuracion de la fuente 1 a D-CLOCK...
[agent] conectando a 192.168.1.247:63740/MorphoManager...
[agent] 3 renglon(es) nuevo(s) desde el ultimo cursor. Empujando a D-CLOCK...
[agent] listo: importados=3 sin_coincidencia=0 ambiguos=0
```

## Dejarlo corriendo solo

El script corre una vez y termina — no necesita quedarse como servicio. Agéndalo
en el **Programador de tareas de Windows** cada 5 minutos (o el intervalo que
configuraste en D-CLOCK):

1. Programador de tareas → Crear tarea básica.
2. Desencadenador: Diariamente, repetir cada 5 minutos, de forma indefinida.
3. Acción: Iniciar un programa.
   - Programa: ruta a `node.exe`
   - Argumentos: `agent.js`
   - Iniciar en: la carpeta de este agente (donde está `config.json`)

Si una ejecución falla, el script termina con código de salida distinto de 0 —
Windows puede configurarse para reintentar o avisar.

## Diagnóstico

- Error de conexión SQL → revisa host/puerto/usuario/contraseña en `config.json`,
  y que esta máquina sí pueda alcanzar el SQL Server (está en la misma red).
- Error 401 `token_invalido` → el `agent_token` no coincide; revisa que lo copiaste
  completo desde D-CLOCK, o regenera el token ahí y actualiza `config.json`.
- Error 404 `fuente_no_encontrada` → el `source_id` no existe o la fuente no está
  en modo "Agente local".
