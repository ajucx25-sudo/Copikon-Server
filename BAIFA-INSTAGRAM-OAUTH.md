# Retorno de Instagram de BAIFA

En Meta, configuración 1165513013139045, registrar exactamente:

    https://copikon-server-y5v5.onrender.com/integrations/instagram/baifa/callback

Una visita sin parámetros confirma la disponibilidad de la ruta, no una vinculación.
El webhook permanece separado en /integrations/instagram/baifa/events.

## Preparación y uso

- En el gestor seguro del servicio: BAIFA_IG_APP_ID (ID de la app de Meta, no el identificador de configuración), BAIFA_IG_ACCOUNT_ID (ID verificado de la cuenta profesional de Instagram de BAIFA, no el ID de la página), BAIFA_IG_APP_SECRET (secreto de esa app), BAIFA_IG_TOKEN_KEY (32 bytes aleatorios en hexadecimal; custodiar y respaldar fuera de la base de datos). No versionar, registrar ni compartir sus valores.
- El cliente con sesión interna de nivel CEO en Copikon solicita mediante POST autenticado /api/generators/baifa-instagram/oauth/start y navega en el mismo navegador a la URL temporal devuelta. No usar como inicio un enlace copiado de la consola de Meta sin el estado de Copikon.
- El ticket dura 60 segundos y el estado 10 minutos. Son de un solo uso, están en memoria y requieren que las solicitudes lleguen a la misma instancia; tras reiniciar o cambiar de instancia se debe iniciar de nuevo. El estado está ligado a una cookie segura del navegador.
- Se exige un único activo asignado, con identificador de Instagram y nombre baifapower.ve. El token se cifra con AES-256-GCM y se guarda únicamente en PostgreSQL; no se devuelve al navegador. No hay renovación automática ni activación automática del webhook. Reautorizar antes de que venza el token y no rotar la clave de cifrado sin migrar o reautorizar el grant.
- No habilitar trazas que registren consultas completas de OAuth, cookies, URLs temporales o cabeceras Authorization en el proxy, hosting o aplicación.

Referencias: [Inicio unificado](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started) y [autenticación](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/authentication).
