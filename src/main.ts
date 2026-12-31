import './tracing';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';

import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';

import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { startWorkerMetricsServer } from './observability/worker-metrics';
import {
  appInternalsEnabled,
  startEventLoopUtilizationSampler,
} from './observability/app-internals';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useLogger(app.get(WINSTON_MODULE_NEST_PROVIDER));
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  app.useGlobalInterceptors(new LoggingInterceptor());
  app.useGlobalFilters(new HttpExceptionFilter());

  const config = new DocumentBuilder()
    .setTitle('Fast Pass API')
    .setDescription('The Fast Pass API description')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api', app, document);

  console.log('Deploy Test: CI/CD Pipeline triggered');
  // Keep idle connections open longer than the load balancer's idle timeout
  // (60s). With Node's 5s default, the ALB can reuse a connection the app has
  // just closed and answer that request with a 502 of its own.
  const server = app.getHttpServer() as {
    keepAliveTimeout: number;
    headersTimeout: number;
  };
  const keepAliveTimeoutMs = Number(
    process.env.HTTP_KEEP_ALIVE_TIMEOUT_MS ?? 65_000,
  );
  server.keepAliveTimeout = keepAliveTimeoutMs;
  server.headersTimeout = keepAliveTimeoutMs + 1_000;
  await app.listen(process.env.PORT ?? 3000);
  await startWorkerMetricsServer();
  if (appInternalsEnabled()) startEventLoopUtilizationSampler();
}
void bootstrap();
