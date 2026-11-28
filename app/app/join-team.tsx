import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  TextInput,
  Alert,
  Platform,
  KeyboardAvoidingView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuthStore } from '../store/auth';
import { useScheduleStore } from '../store/schedule';
import { FieldError, FormErrorBanner } from '../components/FieldError';
import { KeyboardSafeView } from '../components/KeyboardSafeView';
import { ResponsiveContainer } from '../components/ResponsiveLayout';
import { validateInviteCode } from '../utils/validation';

export default function JoinTeamScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ code?: string }>();
  const { user, accessToken, upsertMembership } = useAuthStore();
  const { joinCompanyByInvite } = useScheduleStore();

  const [inviteCode, setInviteCode] = useState(
    params.code ? String(params.code).toUpperCase() : ''
  );
  const [joinLoading, setJoinLoading] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const handleJoinByInvite = async () => {
    const errMsg = validateInviteCode(inviteCode);
    if (errMsg) {
      setCodeError(errMsg);
      setFormError('Please enter a valid invitation code or deep link.');
      return;
    }
    setCodeError(null);
    setFormError(null);

    setJoinLoading(true);
    try {
      const result = await joinCompanyByInvite(
        inviteCode.trim(),
        user?.name || 'Team Member',
        user?.email,
        accessToken || undefined
      );
      await upsertMembership({
        teamId: result.teamId,
        teamName: result.companyName,
        role: result.role,
        membershipStatus: result.membershipStatus,
        joinedAt: new Date().toISOString(),
      });
      Alert.alert(
        result.membershipStatus === 'ACTIVE' ? 'Joined Company Rota!' : 'Join Request Submitted',
        result.membershipStatus === 'ACTIVE'
          ? `Your account is now connected to ${result.companyName}. All your shifts across companies appear on one dashboard.`
          : `Your join request to ${result.companyName} is pending admin approval. Once approved, their shifts will appear automatically alongside your other companies.`,
        [{ text: 'View Dashboard', onPress: () => router.replace('/(tabs)') }]
      );
    } catch (err: any) {
      const msg = err.message || 'Failed to verify invite code.';
      setFormError(msg);
      Alert.alert('Invite Error', msg);
    } finally {
      setJoinLoading(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom', 'left', 'right']}>
      <KeyboardSafeView>
        {/* Navigation Top Bar */}
        <View style={styles.topBar}>
          <TouchableOpacity onPress={() => router.back()} style={styles.backButton} hitSlop={8}>
            <Ionicons name="arrow-back" size={20} color="#0F172A" />
          </TouchableOpacity>
          <View style={{ flex: 1, marginLeft: 12 }}>
            <Text style={styles.topBarTitle}>Join Company Schedule</Text>
            <Text style={styles.topBarSubtitle}>Organization & Team Invitations</Text>
          </View>
        </View>

        <ScrollView
          style={styles.container}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: 160 }]}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          <ResponsiveContainer variant="form" padded={false}>
          {/* Header Illustration Card */}
          <View style={styles.introCard}>
            <View style={styles.iconCircle}>
              <Ionicons name="people" size={32} color="#2563EB" />
            </View>
            <Text style={styles.introTitle}>Add Another Workplace</Text>
            <Text style={styles.introText}>
              Already on Rota? Paste the invite link or company code from another employer to
              manage all your shifts in one dashboard — no new signup required.
            </Text>
          </View>

          {/* Input Card */}
          <View style={styles.formCard}>
            <FormErrorBanner message={formError} />
            <Text style={styles.inputLabel}>Company Invitation Code or Token *</Text>
            <View style={[styles.inputWrap, codeError && styles.inputWrapError]}>
              <Ionicons name="key-outline" size={18} color={codeError ? '#DC2626' : '#64748B'} style={{ marginRight: 10 }} />
              <TextInput
                style={styles.codeTextInput}
                placeholder="Enter invite code or paste link"
                placeholderTextColor="#94A3B8"
                autoCapitalize="characters"
                value={inviteCode}
                onChangeText={(val) => {
                  setInviteCode(val);
                  if (codeError) setCodeError(null);
                  if (formError) setFormError(null);
                }}
              />
              {inviteCode.length > 0 && (
                <TouchableOpacity
                  onPress={() => {
                    setInviteCode('');
                    setCodeError(null);
                  }}
                >
                  <Ionicons name="close-circle" size={18} color="#94A3B8" />
                </TouchableOpacity>
              )}
            </View>
            <FieldError message={codeError} />

            {/* Security Notice */}
            <View style={[styles.securityBadge, { marginTop: 14 }]}>
              <Ionicons name="shield-checkmark" size={15} color="#2563EB" style={{ marginRight: 8 }} />
              <Text style={styles.securityText}>
                Cryptographic Tenant Isolation & Seat Cap Enforced by Server
              </Text>
            </View>

            {/* Join CTA */}
            <TouchableOpacity
              style={[styles.primaryJoinBtn, joinLoading && { opacity: 0.7 }]}
              onPress={handleJoinByInvite}
              disabled={joinLoading}
            >
              <Ionicons name="log-in-outline" size={18} color="#FFFFFF" style={{ marginRight: 6 }} />
              <Text style={styles.primaryJoinBtnText}>
                {joinLoading ? 'Verifying Invite...' : 'Join Company Schedule'}
              </Text>
            </TouchableOpacity>
          </View>
          </ResponsiveContainer>
        </ScrollView>
      </KeyboardSafeView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: '#F0F4FF',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderColor: '#DBEAFE',
  },
  backButton: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  topBarTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: '#0F172A',
  },
  topBarSubtitle: {
    fontSize: 12,
    color: '#64748B',
    marginTop: 1,
  },
  container: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 40,
  },
  introCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 20,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    marginBottom: 14,
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.05,
    shadowRadius: 8,
    elevation: 2,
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
  introTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: '#0F172A',
    marginBottom: 4,
  },
  introText: {
    fontSize: 13,
    color: '#64748B',
    textAlign: 'center',
    lineHeight: 18,
  },
  formCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 18,
    borderWidth: 1,
    borderColor: '#DBEAFE',
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.05,
    shadowRadius: 4,
    elevation: 1,
  },
  inputLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E293B',
    marginBottom: 8,
  },
  inputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFC',
    borderWidth: 1.5,
    borderColor: '#CBD5E1',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  inputWrapError: {
    borderColor: '#DC2626',
    backgroundColor: '#FEF2F2',
  },
  codeTextInput: {
    flex: 1,
    fontSize: 16,
    fontWeight: '800',
    letterSpacing: 1,
    color: '#0F172A',
  },
  presetChipCol: {
    gap: 8,
    marginBottom: 18,
  },
  presetCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    padding: 12,
    borderRadius: 12,
  },
  presetCardSelected: {
    backgroundColor: '#EFF6FF',
    borderColor: '#2563EB',
  },
  presetCardLabel: {
    fontSize: 13,
    fontWeight: '700',
    color: '#334155',
  },
  presetCardLabelSelected: {
    color: '#1D4ED8',
  },
  presetCardCode: {
    fontSize: 11,
    color: '#64748B',
    marginTop: 2,
  },
  securityBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    padding: 12,
    borderRadius: 12,
    marginBottom: 16,
  },
  securityText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#1D4ED8',
    flex: 1,
  },
  primaryJoinBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#2563EB',
    paddingVertical: 14,
    borderRadius: 14,
    shadowColor: '#2563EB',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25,
    shadowRadius: 8,
    elevation: 4,
  },
  primaryJoinBtnText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '800',
  },
});
