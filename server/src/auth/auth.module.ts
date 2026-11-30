import { Global, Module } from '@nestjs/common';
import { SessionController, Sessions } from './session';

@Global()
@Module({ controllers: [SessionController], providers: [Sessions], exports: [Sessions] })
export class AuthModule {}
