import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { COPY } from '../constants/copy';

export function ListSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <View style={styles.skeletonStack} accessibilityLabel={COPY.states.loadingLabel}>
      {Array.from({ length: rows }).map((_, idx) => (
        <View key={idx} style={styles.skeletonCard}>
          <View style={styles.skeletonTop}>
            <View style={[styles.skeletonBlock, { width: 92, height: 18, borderRadius: 6 }]} />
            <View style={[styles.skeletonBlock, { width: 54, height: 18, borderRadius: 6 }]} />
          </View>
          <View style={[styles.skeletonBlock, { width: '68%', height: 16, marginTop: 10 }]} />
          <View style={[styles.skeletonBlock, { width: '48%', height: 12, marginTop: 8 }]} />
          <View style={[styles.skeletonBlock, { width: '100%', height: 6, marginTop: 14, borderRadius: 4 }]} />
        </View>
      ))}
    </View>
  );
}

export function OfflineBanner({ onRetry }: { onRetry?: () => void }) {
  return (
    <View style={styles.offlineBanner} accessibilityRole="alert">
      <Ionicons name="cloud-offline-outline" size={16} color="#92400E" />
      <Text style={styles.offlineText}>{COPY.states.offlineBanner}</Text>
      {onRetry && (
        <TouchableOpacity
          onPress={onRetry}
          style={styles.inlineRetryBtn}
          accessibilityRole="button"
          accessibilityLabel={COPY.states.errorRetry}
          hitSlop={8}
        >
          <Text style={styles.inlineRetryText}>{COPY.states.errorRetry}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

export function ErrorStateCard({
  title = COPY.states.errorTitle,
  message,
  onRetry,
}: {
  title?: string;
  message?: string | null;
  onRetry: () => void;
}) {
  return (
    <View style={styles.stateCard} accessibilityRole="alert">
      <View style={[styles.iconCircle, { backgroundColor: '#FEF2F2' }]}>
        <Ionicons name="alert-circle-outline" size={26} color="#DC2626" />
      </View>
      <Text style={styles.stateTitle}>{title}</Text>
      {message ? <Text style={styles.stateSubtitle}>{message}</Text> : null}
      <TouchableOpacity
        style={styles.retryBtn}
        onPress={onRetry}
        accessibilityRole="button"
        accessibilityLabel={COPY.states.errorRetry}
      >
        <Ionicons name="refresh" size={15} color="#FFFFFF" style={{ marginRight: 6 }} />
        <Text style={styles.retryBtnText}>{COPY.states.errorRetry}</Text>
      </TouchableOpacity>
    </View>
  );
}

export function EmptyStateCard({
  icon,
  title,
  subtitle,
  actionLabel,
  onAction,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  subtitle: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <View style={styles.stateCard}>
      <View style={styles.iconCircle}>
        <Ionicons name={icon} size={26} color="#2563EB" />
      </View>
      <Text style={styles.stateTitle}>{title}</Text>
      <Text style={styles.stateSubtitle}>{subtitle}</Text>
      {actionLabel && onAction && (
        <TouchableOpacity
          style={styles.primaryActionBtn}
          onPress={onAction}
          accessibilityRole="button"
          accessibilityLabel={actionLabel}
        >
          <Text style={styles.primaryActionText}>{actionLabel}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  skeletonStack: { gap: 12 },
  skeletonCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 16,
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  skeletonTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  skeletonBlock: {
    backgroundColor: '#E2E8F0',
    borderRadius: 6,
  },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 12,
    gap: 8,
  },
  offlineText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
    color: '#92400E',
    lineHeight: 16,
  },
  inlineRetryBtn: {
    minHeight: 36,
    paddingHorizontal: 10,
    justifyContent: 'center',
    backgroundColor: '#FEF3C7',
    borderRadius: 8,
  },
  inlineRetryText: {
    fontSize: 12,
    fontWeight: '800',
    color: '#92400E',
  },
  stateCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 24,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    alignItems: 'center',
  },
  iconCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 12,
  },
  stateTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: '#0F172A',
    textAlign: 'center',
  },
  stateSubtitle: {
    fontSize: 13,
    color: '#475569',
    textAlign: 'center',
    lineHeight: 19,
    marginTop: 6,
  },
  primaryActionBtn: {
    marginTop: 16,
    backgroundColor: '#2563EB',
    minHeight: 44,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  primaryActionText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '800',
  },
  retryBtn: {
    marginTop: 16,
    flexDirection: 'row',
    backgroundColor: '#DC2626',
    minHeight: 44,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  retryBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '800',
  },
});
