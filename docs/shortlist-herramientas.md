# Herramientas de Shortlist: qué hacen realmente (verificado el 2026-11-26)

Fuentes oficiales, porque Shortlist no publica un README aparte:

- Server card con los esquemas de cada herramienta: https://api.shortlistapp.co/.well-known/mcp/server-card.json
- Guía para agentes: https://shortlistapp.co/llms.txt
- Página del servidor MCP: https://shortlistapp.co/mcp/
- Registro del servidor: https://shortlistapp.co/mcp/server.json
- Cómo funciona: https://shortlistapp.co/how-it-works/

La lista de herramientas en vivo (`tools/list`) exige iniciar sesión, así que todavía no se pudo contrastar con el servidor real. Ejecuta `agente login` y luego `agente cuenta`.

| Herramienta | Qué hace (según Shortlist) | Parámetros | Devuelve | ¿Gasta crédito? |
|---|---|---|---|---|
| `get_account` | Plan, postulaciones restantes y si el onboarding (CV y algunas respuestas) está completo. Si no lo está, devuelve el enlace para terminarlo. | ninguno | `plan`, `applications_left`*, `onboarding_done`*, `next_step` | No |
| `check_job` | Comprueba si Shortlist puede postular en esa URL, qué portal usa y si ya se postuló. | `job_url`* | `can_apply`*, `portal`, `existing_application_id`, `existing_status` | No ("Free") |
| `send_application` | Abre el formulario real del empleador, lo rellena **con el perfil y el CV de la cuenta de Shortlist**, responde sus preguntas y lo envía. Nunca postula dos veces a la misma vacante. Si la vacante es "stretch" (exigente), devuelve los motivos y no envía ni cobra hasta que se confirme. Si vuelven preguntas, la postulación queda esperando y se responden con `answer_questions`. | `job_url`*, `confirm` (debe ser true, solo después de que la persona vio la vacante y dijo que sí), `acknowledged` (true solo después de que la persona vio por qué es exigente y la quiere igual) | `application_id`, `status`, `questions` | **Sí, 1** |
| `get_applications` | Postulaciones de la cuenta, de la más reciente a la más antigua, o una sola por `application_id` con las preguntas que espera. Estados: queued, filling y submitting (en curso), applied (enviada), needs_input (espera respuestas de la persona) y failed. | `application_id`, `limit` (1-25, por defecto 10), `status` (applied, needs_input, queued o failed) | `applications[]` con `id`*, `status`*, `company`, `title`, `questions` | No |
| `answer_questions` | Responde las preguntas en las que se detuvo una postulación `needs_input` y **la vuelve a ejecutar**. Las claves son las etiquetas exactas que muestra `get_applications`. Las respuestas deben venir de la persona; nunca se adivinan. Shortlist las recuerda para no repetir la misma pregunta. | `application_id`*, `answers`* (etiqueta → respuesta) | `status` | No |
| `search_jobs` | Busca en el tablero en vivo. | `query`, `country`, `remote`, `with_salary`, `limit` (1-20) | `jobs[]`, `total_matches` | No. El agente usa la API pública `/public/jobs`. |

\* obligatorio

## Consecuencias para Nicholas Job Agent

1. **No hay llenado de formularios propio.** `send_application` solo recibe la URL de la vacante y las confirmaciones. Shortlist rellena el formulario con el CV y el perfil guardados en la cuenta de Nicholas. El agente no envía `data/nicholas-profile.json` a ningún sitio.
2. Antes de postular hay que llamar a `get_account`: si `onboarding_done` es false, postular no funcionará.
3. `confirm: true` solo se envía con la aprobación de Nicholas para esa vacante y su confirmación final (escribir ENVIAR). `acknowledged: true` solo se envía después de `confirmar-exigente`.
4. Las postulaciones en `needs_input` se detectan con `get_applications` (`status=needs_input` y el detalle por id). Las preguntas se responden con las etiquetas exactas que da Shortlist.
5. `answer_questions` reanuda la postulación por sí solo. Después se consulta su estado con `get_applications` y se registra.
6. Shortlist también ofrece "Autopilot", que postula por reglas automáticas. **No se usa**: se conserva la aprobación individual de Nicholas.
7. El formato exacto de la respuesta "stretch" no está documentado. El agente conserva el texto completo. Si no lo reconoce, lo marca como `unknown` y no reintenta hasta sincronizar.
