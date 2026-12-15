import { App, ConfigProvider, theme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import type { ReactNode } from 'react';

export function WorkspaceTheme({ children }: { children: ReactNode }) {
  return <ConfigProvider locale={zhCN} theme={{
    algorithm: theme.darkAlgorithm,
    token: {
      colorPrimary: '#3b82f6',
      colorInfo: '#3b82f6',
      colorSuccess: '#34d399',
      colorWarning: '#fbbf24',
      colorError: '#f87171',
      colorBgBase: '#131316',
      colorBgContainer: '#151518',
      colorBgElevated: '#222227',
      colorBorder: '#3f3f47',
      colorBorderSecondary: '#2a2a30',
      colorText: '#ededef',
      colorTextSecondary: '#b5b5be',
      colorTextTertiary: '#8a8a95',
      borderRadius: 6,
      controlHeight: 36,
      controlHeightSM: 30,
      controlHeightLG: 42,
      fontSize: 13.5,
    },
    components: {
      Modal: {
        contentBg: '#1b1b1f',
        headerBg: '#1b1b1f',
        titleColor: '#ededef',
      },
      Input: {
        activeBorderColor: '#60a5fa',
        hoverBorderColor: '#5c5c68',
        activeShadow: '0 0 0 2px rgba(59, 130, 246, 0.2)',
      },
    },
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
