const swagger = require('@fastify/swagger');
const swaggerUi = require('@fastify/swagger-ui');

async function registerSwagger(app) {
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Live API',
        description:
          'Real-time order dispatch, rider location ingestion, live SSE tracking, signed payment webhooks, and grounded AI support.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });
}

module.exports = { registerSwagger };
