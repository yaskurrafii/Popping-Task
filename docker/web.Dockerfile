# Taskpilot web UI: nginx serves web/ and forwards /api and /runner to the api container,
# so the browser, the phone and remote runners all use one address.
FROM nginx:1.27-alpine

COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY web /usr/share/nginx/html

EXPOSE 80
