import { Module } from '@nestjs/common';
import { FileController } from './file.controller';
import { PinataService } from './pinata.service';
import { ConfigModule } from '@nestjs/config';
import { TurnstileService } from './turnstile';
import { UploadLimits } from './upload-limits';
import { OriginPolicy } from './origin';

@Module({
  imports: [ConfigModule.forRoot()],
  controllers: [FileController],
  providers: [PinataService, UploadLimits, TurnstileService, OriginPolicy],
})
export class AppModule {}
