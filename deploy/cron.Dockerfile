# Minimal image for the reminder-sweep cron job. Render runs this container on
# the schedule in render.yaml; it fires one authenticated POST at the web
# service's internal sweep endpoint and exits.
FROM alpine:3.20
RUN apk add --no-cache curl
# The command is provided at runtime by render.yaml's schedule; this default is
# the same call, so the image is usable standalone too.
CMD ["sh", "-c", "curl -fsS -X POST -H \"Authorization: Bearer $CRON_SECRET\" \"$SWEEP_URL\""]
