import React from 'react';
import { Pressable, View } from 'react-native';
import { colors } from '../theme';
import { styles } from '../styles';
import { Text } from './base';

/**
 * 顶层错误边界：release 包里的渲染异常会让 App 直接退出（用户只看到闪退），
 * 这里兜住并展示可读错误，允许重试渲染（恢复会话/接口数据异常时不必重启 App）。
 */
export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: string | null }> {
  state = { error: null as string | null };

  static getDerivedStateFromError(err: unknown) {
    return { error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
  }

  componentDidCatch(err: unknown) {
    console.error('[mobile] render error:', err);
  }

  render() {
    if (this.state.error === null) return this.props.children;
    return (
      <View style={[styles.splash, { paddingHorizontal: 24 }]}>
        <Text style={[styles.pairTitle, { fontSize: 18 }]}>界面出错了</Text>
        <Text style={[styles.hint, { textAlign: 'center' }]}>{this.state.error}</Text>
        <Pressable style={styles.primaryButton} onPress={() => this.setState({ error: null })}>
          <Text style={styles.primaryButtonText}>重试</Text>
        </Pressable>
      </View>
    );
  }
}
