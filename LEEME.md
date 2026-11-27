# Nicholas Job Agent — uso diario

Todos los comandos se ejecutan en PowerShell, desde la carpeta del proyecto.

## Qué hace solo (cada día a las 08:00, sin Claude Code)

Busca vacantes en Shortlist (API pública, sin créditos) y las evalúa contra el perfil.
Si hay sesión de Shortlist, además verifica las mejores con `check_job` y sincroniza
los estados con `get_applications`; todo esto es de solo lectura y no gasta créditos.
Después escribe `reports\oportunidades-AAAA-MM-DD.md` y `reports\pendientes-revision.md`
y muestra una notificación de Windows si hay algo nuevo.
**Nunca envía postulaciones por su cuenta.**

## Una sola vez

```powershell
.\scripts\agente.ps1 login     # Nicholas inicia sesión en Shortlist (OAuth, navegador)
.\scripts\agente.ps1 cuenta    # comprueba que su registro y su CV están completos
```

## Revisar y decidir (Nicholas)

```powershell
.\scripts\agente.ps1 pendientes
.\scripts\agente.ps1 ver d1a71487
.\scripts\agente.ps1 aprobar d1a71487 --por "Nicholas"
.\scripts\agente.ps1 rechazar d1a71487 --por "Nicholas" --motivo "no me interesa"
```

## Comprobar una vacante (check_job, gratis)

```powershell
.\scripts\agente.ps1 comprobar d1a71487                                  # vacante guardada
.\scripts\agente.ps1 comprobar https://boards.greenhouse.io/empresa/jobs/1  # cualquier enlace
```

Responde si Shortlist puede postular, en qué portal y si Nicholas ya se postuló.
No envía nada ni gasta créditos. Admite hasta 20 por comando.

## Enviar (solo vacantes aprobadas)

```powershell
.\scripts\agente.ps1 enviar d1a71487          # modo prueba: comprueba todo, NO envía
.\scripts\agente.ps1 enviar d1a71487 --real   # envío real: pide escribir ENVIAR
```

Un envío real necesita todo esto: `SHORTLIST_SEND_ENABLED=true` en `.env`,
`verificar-seguridad` aprobado con el código actual, la aprobación de Nicholas para esa
vacante, un día por debajo del límite diario, ningún duplicado, créditos disponibles,
la vacante todavía publicada y la confirmación final.

Si Shortlist dice que la vacante es exigente, la postulación no se envía ni se cobra
hasta que Nicholas confirme: `confirmar-exigente <ref> --por "Nicholas"`.

## Después de enviar

Shortlist rellena el formulario con el CV y el perfil guardados en la cuenta de Nicholas;
el agente solo le pasa el enlace de la vacante aprobada. Si el formulario pide algo que
Shortlist no sabe, la postulación queda en `needs_input`. La búsqueda diaria lo detecta
y te avisa.

```powershell
.\scripts\agente.ps1 sincronizar             # estados desde Shortlist (incluye needs_input)
.\scripts\agente.ps1 preguntas               # preguntas del empleador pendientes
.\scripts\agente.ps1 responder <ref>         # modo prueba: valida las respuestas, no envía
.\scripts\agente.ps1 responder <ref> --real  # las envía; Shortlist reanuda la postulación sola
.\scripts\agente.ps1 registro                # historial de resultados y errores
```

El historial está en `logs\postulaciones.jsonl`. Guarda las preguntas pero no las
respuestas de Nicholas, que quedan solo en `data\confirmed-answers.json`.
Qué hace cada herramienta de Shortlist: `docs\shortlist-herramientas.md`.

## Mantenimiento

```powershell
.\scripts\agente.ps1 estado
.\scripts\agente.ps1 verificar-seguridad
powershell -ExecutionPolicy Bypass -File scripts\register-task.ps1   # (re)registra la tarea, sin duplicar
```

Registros: `logs\search-AAAA-MM-DD.log` (se guardan 60 días).
Códigos de salida: 0 = ok · 1 = error · 2 = sin respuesta de búsquedas · 3 = ya había una ejecución en curso · 4 = hay que volver a iniciar sesión.
