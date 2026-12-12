import { Module } from '@nestjs/common';
import { CostService } from './cost.service';
import { CostStore } from './cost.store';

@Module({
  providers: [CostStore, CostService],
  exports: [CostStore, CostService],
})
export class CostCoreModule {}
