import { App, ConfigProvider, theme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import type { ReactNode } from 'react';

export function WorkspaceTheme({ children }: { children: ReactNode }) {
  return <ConfigProvider locale={zhCN} theme={{
    algorithm: theme.darkAlgorithm,
    token: { colorPrimary: '#468ff4', colorBgBase: '#191919', colorBgContainer: '#252525', colorBgElevated: '#292929', borderRadius: 6 },
  }}><App>{children}</App></ConfigProvider>;
}

export function useConfirmAction() {
  const { modal } = App.useApp();
  return async (message: string) => {
    const [title, ...detail] = message.split(/(?<=？)\s*/u);
    const destructive = /^(永久)?删除/.test(title);
    return await modal.confirm({ title, content: detail.join(''), centered: true,
      okText: destructive ? '删除' : '确认', okButtonProps: { danger: destructive }, cancelText: '取消',
      focusable: { autoFocusButton: 'cancel' }, mask: { closable: false },
    });
  };
}
