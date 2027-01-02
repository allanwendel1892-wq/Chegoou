/**
 * SISTEMA CHEGOOU - CORE APPLICATION
 * Versão: 2.0.0 (PWA Optimized)
 * Descrição: Gestão completa de delivery, marketplace e logística.
 */

import DigitalMenuView from './components/DigitalMenuView';

import React, { 
    useState,
    lazy,
    Suspense,
    useEffect, 
    useRef,
    useMemo
} from 'react';

// --- DEFINIÇÕES DE TIPOS E INTERFACES ---
import { 
    User, 
    Company, 
    Product, 
    Order, 
    FinancialRecord, 
    ChatMessage, 
    CreditCard, 
    Address, 
    WithdrawalRequest, 
    Coupon 
} from './types';

// --- COMPONENTES DE VISUALIZAÇÃO ---
const AuthView = lazy(() => import('./components/AuthView'));
const AdminView = lazy(() => import('./components/AdminView'));
const PartnerView = lazy(() => import('./components/PartnerView'));
const CourierView = lazy(() => import('./components/CourierView'));
const ClientView = lazy(() => import('./components/ClientView'));
const TableKioskView = lazy(() => import('./components/TableKioskView'));
const KitchenScreen = lazy(() => import('./components/StaffScreens').then(m => ({ default: m.KitchenScreen })));
const PanelScreen = lazy(() => import('./components/StaffScreens').then(m => ({ default: m.PanelScreen })));

// --- SERVIÇOS E UTILITÁRIOS ---
import { supabase } from './services/supabaseClient';
import { PaymentService } from './services/paymentService';
import { cartUsage, fetchAvailability, normalizeName, sellLimit } from './services/stockService';
import { customerMenu, goneFromMenu, withOption } from './services/menuService';
import { 
    Loader2, 
    AlertCircle, 
    Database, 
    Lock,
    Store, // Usado na tela de "Loja não encontrada" do Cardápio Digital
    Download // Adicionado para o botão de instalação
} from 'lucide-react';

// >>> MOTOR DO PWA (Registro do Service Worker) <<<
import { registerSW } from 'virtual:pwa-register';

// O PWA só vai tentar baixar o cache offline DEPOIS que o app abrir
window.addEventListener('load', () => {
    registerSW({ immediate: true });
});

// >>> RECURSOS DE ÁUDIO PARA NOTIFICAÇÕES <<<
import somMensagem from './somMensagem.mp3';
import somPedido from './somPedido.mp3';
import somEntrega from './somEntrega.mp3';

// -----------------------------------------------------------------------------
// FUNÇÕES UTILITÁRIAS GLOBAIS
// -----------------------------------------------------------------------------

/**
 * Cálculo de distância entre dois pontos (Haversine)
 */
const getDistanceFromLatLonInKm = (lat1: number, lon1: number, lat2: number, lon2: number) => {
  if (!lat1 || !lon1 || !lat2 || !lon2) return Infinity;
  const R = 6371; // Raio da Terra em Km
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a = 
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const distance = R * c;
  return distance;
};

/**
 * Preparação de payload de produto para o banco de dados
 */
const prepareProductPayload = (product: Product) => {
    return {
        id: product.id,
        companyId: product.companyId,
        name: product.name,
        description: product.description || '',
        category: product.category,
        price: product.price,
        image: product.image,
        isAvailable: product.isAvailable,
        pricingMode: product.pricingMode || 'default',
        groups: product.groups ? JSON.parse(JSON.stringify(product.groups)) : [],
        stock: product.stock !== undefined ? product.stock : null,
        // Código de barras: só é enviado quando o campo existe no produto (evita erro se a coluna ainda não foi criada)
        ...((product as any).barcode !== undefined ? { barcode: (product as any).barcode || null } : {})
    };
};

/**
 * Mostra os ingredientes da ficha técnica na descrição de cada opção/sabor
 * do cardápio. Se o estoque não estiver configurado, devolve os produtos como vieram.
 */
const enrichProductsWithIngredients = async (fetchedProducts: Product[]): Promise<Product[]> => {
    if (!fetchedProducts || fetchedProducts.length === 0) return fetchedProducts;

    try {
        const companyIds = Array.from(new Set(fetchedProducts.map(p => String(p.companyId))));
        const { data: recipes, error } = await supabase
            .from('stock_recipes')
            .select('company_id, product_id, option_key, inventory_item_id')
            .eq('target', 'option')
            .in('company_id', companyIds);
        if (error) throw error;
        if (!recipes || recipes.length === 0) return fetchedProducts;

        const itemIds = Array.from(new Set(recipes.map((r: any) => r.inventory_item_id)));
        const { data: items, error: itemsError } = await supabase.from('inventory_items').select('id, name').in('id', itemIds);
        if (itemsError) throw itemsError;
        const itemNames = new Map((items || []).map((i: any) => [String(i.id), i.name as string]));

        // Chave: loja + produto ('' = ficha que vale para todos) + opção
        const ingredients = new Map<string, string[]>();
        recipes.forEach((r: any) => {
            const name = itemNames.get(String(r.inventory_item_id));
            if (!name) return;
            const key = `${r.company_id}|${r.product_id || ''}|${r.option_key}`;
            ingredients.set(key, [...(ingredients.get(key) || []), name]);
        });

        return fetchedProducts.map(product => !Array.isArray(product.groups) ? product : {
            ...product,
            groups: product.groups.map(group => !Array.isArray(group.options) ? group : {
                ...group,
                options: group.options.map(option => {
                    const optionKey = normalizeName(option.name);
                    const names = ingredients.get(`${product.companyId}|${product.id}|${optionKey}`) || ingredients.get(`${product.companyId}||${optionKey}`);
                    return names ? { ...option, description: names.join(', ') } : option;
                })
            })
        });
    } catch (error) {
        console.error("Erro ao enriquecer produtos com ingredientes:", error);
        return fetchedProducts;
    }
};

/**
 * Normalização de números de WhatsApp para o formato internacional
 */
const normalizeWhatsApp = (phone: string) => {
    if (!phone) return phone;
    let clean = phone.replace(/\D/g, ''); 

    // Remove zero inicial se houver
    if (clean.startsWith('0')) {
        clean = clean.substring(1);
    }

    // Adiciona código do país se faltar
    if (clean.length === 10 || clean.length === 11) {
        clean = '55' + clean;
    }

    // Ajuste de nono dígito para regiões específicas
    if (clean.length === 13 && clean.startsWith('55')) {
        const ddd = parseInt(clean.substring(2, 4), 10);
        if (ddd > 28 && clean[4] === '9') {
            clean = clean.substring(0, 4) + clean.substring(5); 
        }
    }

    return clean;
};

/**
 * Função Global de Geolocalização via Navegador (PWA Ready)
 */
export const getDeviceLocation = async () => {
    console.log("Iniciando captura de localização via navegador...");
    return new Promise<{lat: number, lng: number}>((resolve, reject) => {
        if (!navigator.geolocation) {
            reject(new Error("Geolocalização não suportada pelo navegador."));
            return;
        }

        navigator.geolocation.getCurrentPosition(
            (pos) => {
                console.log("Localização obtida com sucesso.");
                resolve({ 
                    lat: pos.coords.latitude, 
                    lng: pos.coords.longitude 
                });
            },
            (err) => {
                console.error("Erro ao obter localização:", err);
                reject(err);
            },
            { 
                enableHighAccuracy: true,
                timeout: 10000,
                maximumAge: 0
            }
        );
    });
};

// -----------------------------------------------------------------------------
// COMPONENTE PRINCIPAL
// -----------------------------------------------------------------------------

/**
 * Utilitário de Timeout para evitar bloqueio infinito
 * Garante que nenhuma requisição fique travada indefinidamente: se a
 * promise não resolver dentro de `ms`, rejeita com um erro TIMEOUT.
 */
const withTimeout = <T,>(promise: Promise<T>, ms: number = 5000): Promise<T> => {
    return Promise.race([
        promise,
        new Promise<T>((_, reject) =>
            setTimeout(() => reject(new Error('TIMEOUT')), ms)
        )
    ]);
};

const App: React.FC = () => {
  // ---------------------------------------------------------------------------
  // ROTEAMENTO PÚBLICO: CARDÁPIO DIGITAL (SEM LOGIN)
  // Detecta URLs no formato /cardapio/:companyId para liberar acesso
  // ao DigitalMenuView sem exigir autenticação.
  // ---------------------------------------------------------------------------
  const menuRouteMatch = window.location.pathname.match(/^\/cardapio\/([^/?#]+)/);
  const publicMenuCompanyId = menuRouteMatch ? decodeURIComponent(menuRouteMatch[1]) : null;

  // ESTADOS DE AUTENTICAÇÃO E USUÁRIO
  // CORREÇÃO DE SESSÃO (BUG DO APP DESLOGANDO EM SEGUNDO PLANO):
  // O useState puro perdia o usuário sempre que o app ia para segundo
  // plano no mobile (a aba/WebView é suspensa/recriada pelo SO). Agora o
  // estado inicial tenta ler do localStorage antes de cair para `null`,
  // então uma sessão já logada sobrevive a esse ciclo de suspensão.
  const [currentUser, setCurrentUser] = useState<User | null>(() => {
      try {
          const stored = localStorage.getItem('chegoou_user');
          return stored ? JSON.parse(stored) : null;
      } catch (e) {
          console.error("Erro ao ler sessão salva do localStorage:", e);
          return null;
      }
  });
  const currentUserRef = useRef<User | null>(null);
  
  useEffect(() => { 
    currentUserRef.current = currentUser; 
  }, [currentUser]);

  // Mantém o localStorage sempre sincronizado com o usuário logado.
  // Dispara tanto no login (quando handleLogin chama setCurrentUser)
  // quanto no logout (quando currentUser vira null).
  useEffect(() => {
      try {
          if (currentUser) {
              localStorage.setItem('chegoou_user', JSON.stringify(currentUser));
          } else {
              localStorage.removeItem('chegoou_user');
          }
      } catch (e) {
          console.error("Erro ao persistir sessão no localStorage:", e);
      }
  }, [currentUser]);

  // MUTEX/LOCK: Evita que o polling sobrescreva atualizações otimistas de pedidos
  // que ainda estão sendo persistidas no banco (efeito "bate e volta").
  const lockedOrders = useRef(new Set<string>());

  // --- LÓGICA DE INSTALAÇÃO PWA ---
  const [deferredPrompt, setDeferredPrompt] = useState<any>(null);

  useEffect(() => {
    const handleBeforeInstallPrompt = (e: Event) => {
      // Impede que o mini-infobar apareça no mobile
      e.preventDefault();
      // Guarda o evento para ser disparado depois
      setDeferredPrompt(e);
      console.log("Evento beforeinstallprompt capturado.");
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    };
  }, []);

  const handleInstall = async () => {
    if (!deferredPrompt) return;

    // Mostra o prompt de instalação
    deferredPrompt.prompt();

    // Aguarda a resposta do usuário
    const { outcome } = await deferredPrompt.userChoice;
    console.log(`Usuário respondeu ao prompt de instalação: ${outcome}`);

    // Limpa o prompt independentemente do resultado
    setDeferredPrompt(null);
  };
  // --------------------------------

  // ESTADOS DE NOTIFICAÇÃO (TOAST INTERNO)
  const [inAppNotification, setInAppNotification] = useState<{
    title: string;
    message: string;
    icon: string;
  } | null>(null);

  /**
   * Exibe notificação visual na tela
   */
  const showInAppNotification = (title: string, message: string, icon: string) => {
      setInAppNotification({ title, message, icon });
      setTimeout(() => setInAppNotification(null), 5000); 
  };

  // ESTADOS DE CARREGAMENTO E ERRO
  // isLoading agora só controla o carregamento dos dados do PAINEL (admin/parceiro/entregador/cliente).
  // Ele NÃO bloqueia mais a tela de Login nem o Cardápio Digital, que têm seus próprios estados abaixo.
  const [isLoading, setIsLoading] = useState(true);
  const [connectionError, setConnectionError] = useState<{
    title: string;
    message: string;
    type: 'network' | 'permission' | 'unknown';
  } | null>(null);

  // ESTADOS EXCLUSIVOS DO CARDÁPIO DIGITAL PÚBLICO (rota /cardapio/:companyId)
  // Isolados do carregamento geral do painel para abrir instantaneamente.
  const [isMenuLoading, setIsMenuLoading] = useState(true);
  const [menuError, setMenuError] = useState<string | null>(null);
  
  // ESTADOS DE DADOS GLOBAIS
  const [users, setUsers] = useState<User[]>([]);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const menuProducts = useMemo(() => customerMenu(products), [products]); // sem os itens em falta
  const [orders, setOrders] = useState<Order[]>([]);
  const [coupons, setCoupons] = useState<Coupon[]>([]);
  const [withdrawals, setWithdrawals] = useState<WithdrawalRequest[]>([]);
  const [chats, setChats] = useState<Record<string, ChatMessage[]>>({});

  // CONFIGURAÇÕES GLOBAIS DA PLATAFORMA
  const [globalSettings, setGlobalSettings] = useState({
      platformFee: 0.49, 
      minWithdrawal: 50,
      maintenanceMode: false
  });

  const ordersRef = useRef<Order[]>([]);
  useEffect(() => { 
    ordersRef.current = orders; 
  }, [orders]);

    const myPartnerCompany = currentUser?.role === 'partner' 
      ? companies.find(c => c.id === currentUser.id) 
      : null;

  const partnerOrders = useMemo(() => {
      return orders.filter(o => o.companyId === myPartnerCompany?.id);
  }, [orders, myPartnerCompany?.id]);

  const partnerProducts = useMemo(() => {
      return products.filter(p => p.companyId === myPartnerCompany?.id);
  }, [products, myPartnerCompany?.id]);

  // ---------------------------------------------------------------------------
  // EFEITOS DE SISTEMA
  // ---------------------------------------------------------------------------

  /**
   * Aviso de Instalação para iPhone (iOS PWA)
   */
  useEffect(() => {
    const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent);
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches;
    
    // Adicionamos "!publicMenuCompanyId" para que o alerta NÃO dispare na tela do Cardápio Digital
    if (isIos && !isStandalone && !publicMenuCompanyId) {
      setTimeout(() => {
        alert("Dica Chegoou: Para instalar o App, clique no ícone de 'Compartilhar' no seu Safari e escolha 'Adicionar à Tela de Início' 📲");
      }, 6000);
    }
  }, [publicMenuCompanyId]); // Variável adicionada ao array de dependências

    
  /**
   * Processamento de retorno de pagamento (Mercado Pago / Outros)
   */
  useEffect(() => {
      const handlePaymentReturn = async () => {
          const query = new URLSearchParams(window.location.search);
          const collectionStatus = query.get('collection_status');
          const externalReference = query.get('external_reference');

          if (collectionStatus === 'approved' && externalReference) {
              console.log("Pagamento aprovado detectado para o pedido:", externalReference);
              try {
                  const { error } = await supabase
                      .from('orders')
                      .update({ 
                          status: 'pending',
                          paymentStatus: 'approved' 
                      })
                      .eq('id', externalReference);
                  
                  if (error) throw error;
                  
                  showInAppNotification(
                      "Sucesso!",
                      "Pagamento confirmado! Seu pedido foi enviado para a loja.",
                      "✅"
                  );
                  
                  setOrders(prev => prev.map(o => o.id === externalReference ? { ...o, status: 'pending', paymentStatus: 'approved' } : o));

              } catch (e) {
                  console.error("Erro ao confirmar pagamento no retorno:", e);
              } finally {
                  // Limpa a URL para evitar reprocessamento ao recarregar
                  window.history.replaceState({}, document.title, window.location.pathname);
              }
          }
      };

      if (currentUser) {
          handlePaymentReturn();
      }
  }, [currentUser]);

  /**
   * Busca inicial de dados (sem Realtime — apenas REST/HTTP via Supabase)
   * O Realtime (WebSocket) foi desativado propositalmente. Todo o sistema
   * agora se mantém sincronizado via polling (ver useEffect abaixo).
   *
   * ROTEAMENTO DE CARREGAMENTO:
   * - Se for o Cardápio Digital (/cardapio/:id) -> busca SÓ a loja + produtos dela.
   * - Caso contrário -> busca o pacote completo do painel (companies, products,
   *   orders, users, coupons, withdrawals, messages), sem travar a tela de login,
   *   que já é exibida instantaneamente (ver LÓGICA DE RENDERIZAÇÃO mais abaixo).
   */
    useEffect(() => {
    if (publicMenuCompanyId) {
      fetchPublicMenuData();
      return;
    }
    if (!currentUser) return; // sem login, não baixa nada
    fetchInitialData();
  }, [currentUser?.id]);

    // --- SUPABASE REALTIME: PEDIDOS, CHAT E SAQUES ---
  useEffect(() => {
      if (!currentUser) return;

      console.log("Iniciando canais do Supabase Realtime...");

      // 1. CANAL DE PEDIDOS
      const ordersChannel = supabase
          .channel('public:orders')
          .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, (payload) => {
              if (payload.eventType === 'DELETE') {
                  setOrders(prev => prev.filter(o => o.id !== payload.old.id));
                  return;
              }

              const incomingOrder = { ...payload.new, timestamp: new Date(payload.new.timestamp) } as Order;
              if (lockedOrders.current.has(incomingOrder.id)) return;

              let shouldProcess = false;
              if (currentUser.role === 'admin') shouldProcess = true;
              else if (currentUser.role === 'partner' && incomingOrder.companyId === currentUser.id) shouldProcess = true;
              else if (currentUser.role === 'client' && incomingOrder.customerId === currentUser.id) shouldProcess = true;
              else if (currentUser.role === 'courier' && incomingOrder.companyId === (currentUser as any).companyId) shouldProcess = true;

              if (!shouldProcess) return;

              setOrders((prevOrders) => {
    const existing = prevOrders.find(o => o.id === incomingOrder.id);
    if (payload.eventType === 'INSERT' || !existing) {
        // CORREÇÃO: Só emite alerta sonoro se for de fato um INSERT (pedido inédito)
        if (currentUser.role === 'partner' && payload.eventType === 'INSERT' && (incomingOrder as any).origin !== 'salon') {
            new Audio(somPedido).play().catch(() => {});
            showInAppNotification("Novo Pedido!", `Você recebeu um pedido de ${incomingOrder.customerName}`, "🔔");
        }
        return [incomingOrder, ...prevOrders].sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
    } 
                  if (payload.eventType === 'UPDATE') {
                      if (existing.status !== incomingOrder.status || existing.paymentStatus !== incomingOrder.paymentStatus) {
                          if (currentUser.role === 'client') {
                              if (incomingOrder.deliveryMethod === 'delivery' && existing.status !== 'delivering' && incomingOrder.status === 'delivering') {
                                  new Audio(somEntrega).play().catch(() => {});
                                  showInAppNotification('Chegoou! 🛵', `Seu pedido de ${incomingOrder.companyName} saiu para entrega!`, '🛵');
                              } else if (incomingOrder.deliveryMethod === 'pickup' && existing.status !== 'ready' && incomingOrder.status === 'ready') {
                                  new Audio(somEntrega).play().catch(() => {});
                                  showInAppNotification('Tá na mão! 🛍️', `Seu pedido de ${incomingOrder.companyName} está pronto no balcão!`, '🛍️');
                              }
                          }
                      }
                      // Mescla com o pedido local: o Realtime pode omitir colunas grandes (jsonb/TOAST,
                      // ex: items) em UPDATEs, o que apagaria os dados do card se substituíssemos tudo.
                      return prevOrders.map(o => o.id === incomingOrder.id ? { ...o, ...incomingOrder } : o).sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
                  }
                  return prevOrders;
              });
          }).subscribe((status) => {
              // Se o canal cair (rede instável, aba em segundo plano), ressincroniza assim que reconectar
              if (status === 'SUBSCRIBED') {
                  syncActiveOrders();
              } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
                  console.warn("Canal de pedidos do Realtime instável:", status);
              }
          });

      // 2. CANAL DE MENSAGENS (CHAT)
      const messagesChannel = supabase
          .channel('public:messages')
          .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, (payload) => {
              const newMsg = { ...payload.new, timestamp: new Date(payload.new.timestamp) } as ChatMessage;

              setChats(prev => {
                  const currentList = prev[newMsg.orderId] || [];
                  if (currentList.some(m => m.id === newMsg.id)) return prev; // Evita duplicidade

                  // Toca o som apenas se a mensagem não foi enviada pelo próprio usuário logado
                  if (currentUser.role !== newMsg.senderRole) {
                      new Audio(somMensagem).play().catch(() => {});
                      showInAppNotification("Nova mensagem", newMsg.text, '💬');
                  }

                  return { ...prev, [newMsg.orderId]: [...currentList, newMsg] };
              });
          }).subscribe();

      // 3. CANAL DE CARTEIRA / SAQUES
      const withdrawalsChannel = supabase
          .channel('public:withdrawals')
          .on('postgres_changes', { event: '*', schema: 'public', table: 'withdrawal_requests' }, (payload) => {
              if (payload.eventType === 'DELETE') {
                  setWithdrawals(prev => prev.filter(w => w.id !== payload.old.id));
                  return;
              }

              const incoming = payload.new as WithdrawalRequest;

              let shouldProcess = false;
              if (currentUser.role === 'admin') shouldProcess = true;
              else if (currentUser.role === 'partner' && (incoming.companyId === currentUser.id || incoming.userId === currentUser.id)) shouldProcess = true;
              else if (currentUser.role === 'courier' && incoming.userId === currentUser.id) shouldProcess = true;

              if (!shouldProcess) return;

              setWithdrawals(prev => {
                  const existing = prev.find(w => w.id === incoming.id);
                  if (!existing) return [incoming, ...prev];
                  return prev.map(w => w.id === incoming.id ? incoming : w);
              });
          }).subscribe();

      // LIMPEZA DOS CANAIS AO DESLOGAR
      return () => {
          supabase.removeChannel(ordersChannel);
          supabase.removeChannel(messagesChannel);
          supabase.removeChannel(withdrawalsChannel);
      };
  }, [currentUser]);
  // ---------------------------------------------------------
  // -------------------------------
  // ---------------------------------------------------------------------------
  // MANIPULADORES DE DADOS (HANDLERS)
  // ---------------------------------------------------------------------------

  /**
   * Busca inicial de todos os dados do sistema
   */
  /**
   * Busca inicial de todos os dados do sistema
   */
  /**
   * Busca RÁPIDA e ISOLADA para o Cardápio Digital Público.
   * Só baixa a loja e os produtos daquela loja — nada de orders, users,
   * coupons, withdrawals ou messages. Não usa nem depende de isLoading
   * do painel, então o cardápio abre assim que essas 2 consultas voltarem.
   */
  const fetchPublicMenuData = async () => {
      setIsMenuLoading(true);
      setMenuError(null);
      try {
          const [{ data: singleCompany, error: companyErr }, { data: storeProducts, error: productsErr }] =
              await Promise.all([
                  supabase.from('companies').select('*').eq('id', publicMenuCompanyId),
                  supabase.from('products').select('*').eq('companyId', publicMenuCompanyId)
              ]);

          if (companyErr) throw companyErr;
          if (productsErr) throw productsErr;

          if (singleCompany) setCompanies(singleCompany);
          if (storeProducts) {
              const enrichedProducts = await enrichProductsWithIngredients(storeProducts);
              setProducts(enrichedProducts);
          }
      } catch (error: any) {
          console.error("Erro ao carregar cardápio digital:", error);
          setMenuError(error.message || "Não foi possível carregar o cardápio agora.");
      } finally {
          setIsMenuLoading(false);
      }
  };

  /**
   * DADOS ESSENCIAIS (bloqueia a tela de carregamento)
   * Busca apenas companies, products e pedidos ATIVOS — o mínimo para o
   * usuário conseguir abrir o app e trabalhar (ex: motoboy ver suas rotas).
   * É envolvida por `withTimeout` em `fetchInitialData`, então mesmo que
   * demore, a tela é liberada no máximo em 5s.
   */
  const fetchEssentialData = async (): Promise<Order[]> => {
      // Usa o usuário logado (via ref, que já reflete o localStorage restaurado)
      // para decidir quais filtros aplicar nas queries ANTES de disparar tudo.
      const role = currentUserRef.current?.role;
      const userId = currentUserRef.current?.id;
      const courierCompanyId = (currentUserRef.current as any)?.companyId; // Necessário para motoboys

      const ACTIVE_STATUSES = ['pending', 'preparing', 'ready', 'waiting_courier', 'delivering', 'waiting_payment'];

      // --- Monta as queries dinamicamente conforme o perfil de quem logou ---
      let productsQuery: any = supabase.from('products').select('*').limit(5000);
      let ordersQuery: any = supabase.from('orders').select('*').limit(5000);

      if (role === 'partner' && userId) {
          // Parceiro só precisa dos produtos/pedidos da própria loja.
          productsQuery = supabase.from('products').select('*').eq('companyId', userId);

          // Pedidos ativos da loja (histórico entra depois, em background).
          ordersQuery = supabase.from('orders').select('*')
              .eq('companyId', userId)
              .in('status', ACTIVE_STATUSES);

      } else if (role === 'client' && userId) {
          // Cliente só precisa dos próprios pedidos.
          ordersQuery = supabase.from('orders').select('*')
              .eq('customerId', userId)
              .limit(5000);

      } else if (role === 'courier' && userId) {
          // Entregador não precisa baixar o cardápio
          productsQuery = Promise.resolve({ data: [], error: null }) as any;

          if (courierCompanyId) {
              // Entregador só baixa pedidos do restaurante que ele está vinculado
              ordersQuery = supabase.from('orders').select('*')
    .eq('companyId', courierCompanyId)
    .in('status', ACTIVE_STATUSES);
          } else {
              // Sem vínculo, não baixa pedidos
              ordersQuery = Promise.resolve({ data: [], error: null }) as any;
          }
      }
      // admin / não logado: mantém as queries completas (comportamento anterior).

      // --- Dispara as requisições essenciais em paralelo (elimina o waterfall) ---
      const [companiesRes, productsRes, ordersRes] = await Promise.all([
          supabase.from('companies').select('*'),
          productsQuery,
          ordersQuery
      ]);

      // Erros críticos: qualquer um desses impede o app de funcionar corretamente.
      if (companiesRes.error) throw companiesRes.error;
      if (productsRes.error) throw productsRes.error;
      if (ordersRes.error) throw ordersRes.error;

      if (companiesRes.data) setCompanies(companiesRes.data);

      if (productsRes.data) {
          const enrichedProducts = await enrichProductsWithIngredients(productsRes.data);
          setProducts(enrichedProducts);
      }

      const formattedOrders: Order[] = (ordersRes.data || []).map((o: any) => ({
          ...o,
          timestamp: new Date(o.timestamp)
      }));
      formattedOrders.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
      setOrders(formattedOrders);
      // Atualiza a ref imediatamente (sem esperar o próximo render) para que
      // fetchSecondaryData já possa filtrar mensagens pelos pedidos ativos.
      ordersRef.current = formattedOrders;

      return formattedOrders;
  };

  /**
   * DADOS SECUNDÁRIOS (roda em background, não trava a tela)
   * Busca histórico de pedidos, usuários, cupons, saques e mensagens.
   * Erros aqui nunca disparam a tela de erro de conexão — só ficam de fora
   * do estado, com um aviso no console.
   */
  const fetchSecondaryData = async () => {
      const role = currentUserRef.current?.role;
      const userId = currentUserRef.current?.id;

      const INACTIVE_STATUSES = ['delivered', 'cancelled'];
      const HISTORY_PAGE_SIZE = 50;
      const ACTIVE_CHAT_STATUSES = ['pending', 'preparing', 'ready', 'waiting_courier', 'delivering'];

      let ordersHistoryQuery: PromiseLike<{ data: any[] | null; error: any }> = Promise.resolve({ data: [], error: null });
      let usersQuery: any = role === 'admin'
    ? supabase.from('users').select('*').order('name').limit(100)   // só uma amostra inicial
    : supabase.from('users').select('*').limit(5000);
      let couponsQuery: any = supabase.from('coupons').select('*');
      let withdrawalsQuery: any = supabase.from('withdrawal_requests').select('*');

      // Mensagens: NUNCA a tabela inteira — só as dos pedidos ativos, igual ao polling.
      const activeOrderIds = ordersRef.current
          .filter(o => ACTIVE_CHAT_STATUSES.includes(o.status))
          .map(o => o.id);
      let messagesQuery: PromiseLike<{ data: any[] | null; error: any }> = activeOrderIds.length > 0
          ? supabase.from('messages').select('*').in('orderId', activeOrderIds).order('timestamp', { ascending: true })
          : Promise.resolve({ data: [], error: null });

      if (role === 'partner' && userId) {
          // Últimos 50 pedidos inativos (concluídos/cancelados) da loja.
          ordersHistoryQuery = supabase.from('orders').select('*')
              .eq('companyId', userId)
              .in('status', INACTIVE_STATUSES)
              .order('timestamp', { ascending: false })
              .limit(HISTORY_PAGE_SIZE);

          // Baixar apenas os usuários que são o próprio parceiro OU entregadores vinculados a ele
          usersQuery = supabase.from('users').select('*').or(`id.eq.${userId},companyId.eq.${userId}`);

          // Baixar apenas cupons deste restaurante
          couponsQuery = supabase.from('coupons').select('*').eq('companyId', userId);

          // Baixar saques apenas deste restaurante (seja do parceiro ou repasses dos motoboys)
          withdrawalsQuery = supabase.from('withdrawal_requests').select('*').or(`userId.eq.${userId},companyId.eq.${userId}`);

      } else if (role === 'courier' && userId) {
          // Entregador não precisa da lista de usuários nem de cupons
          usersQuery = supabase.from('users').select('*').eq('id', userId);
          couponsQuery = Promise.resolve({ data: [], error: null });

          // Histórico do entregador: corridas entregues por ele e ainda não pagas
          ordersHistoryQuery = supabase.from('orders').select('*')
              .eq('courierId', userId)
              .eq('status', 'delivered')
              .or('courierPaid.is.null,courierPaid.eq.false')
              .order('timestamp', { ascending: false })
              .limit(500);

          // Entregador só baixa seus próprios saques
          withdrawalsQuery = supabase.from('withdrawal_requests').select('*').eq('userId', userId);
      }
      // client / admin / não logado: mantém as queries completas (comportamento anterior).

      try {
          const [ordersHistoryRes, usersRes, couponsRes, withdrawalsRes, messagesRes] = await Promise.all([
              ordersHistoryQuery,
              usersQuery,
              couponsQuery,
              withdrawalsQuery,
              messagesQuery
          ]);

          // Mescla o histórico recém-chegado aos pedidos ativos já em tela, sem duplicar.
          if (!ordersHistoryRes.error && ordersHistoryRes.data && ordersHistoryRes.data.length > 0) {
              setOrders(prevOrders => {
                  const merged = new Map<string, Order>(prevOrders.map(o => [o.id, o]));
                  (ordersHistoryRes.data as any[]).forEach((o: any) => {
                      if (!merged.has(o.id)) {
                          merged.set(o.id, { ...o, timestamp: new Date(o.timestamp) });
                      }
                  });
                  const combined = Array.from(merged.values()).sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
                  ordersRef.current = combined;
                  return combined;
              });
          } else if (ordersHistoryRes.error) {
              console.warn("Histórico de pedidos não acessível.");
          }

          if (!usersRes.error && usersRes.data) {
              setUsers(usersRes.data);
          } else if (usersRes.error) {
              console.warn("Tabela de usuários não acessível.");
          }

          // Erros não-críticos: não travam o app, só ficam de fora do estado.
          if (!couponsRes.error && couponsRes.data) {
              setCoupons(couponsRes.data);
          } else if (couponsRes.error) {
              console.warn("Tabela de cupons não acessível ou vazia.");
          }

          if (!withdrawalsRes.error && withdrawalsRes.data) {
              setWithdrawals(withdrawalsRes.data);
          } else if (withdrawalsRes.error) {
              console.warn("Tabela de saques não acessível.");
          }

          if (!messagesRes.error && messagesRes.data) {
              const groupedChats: Record<string, ChatMessage[]> = {};
              (messagesRes.data as ChatMessage[]).forEach((msg) => {
                  if (!groupedChats[msg.orderId]) groupedChats[msg.orderId] = [];
                  groupedChats[msg.orderId].push({
                      ...msg,
                      timestamp: new Date(msg.timestamp)
                  });
              });
              setChats(groupedChats);
          } else if (messagesRes.error) {
              console.error("Erro ao carregar histórico de mensagens.");
          }
      } catch (error) {
          // Dados secundários nunca devem travar a tela nem gerar erro de conexão.
          console.error("Erro ao carregar dados secundários (background):", error);
      }
  };

  const fetchInitialData = async () => {
      setIsLoading(true);
      setConnectionError(null);
      console.log("Iniciando carregamento de dados globais otimizado...");

      try {
          // 1. Busca APENAS o essencial para a tela abrir, com limite de 5 segundos
          await withTimeout(fetchEssentialData(), 5000);
      } catch (error: any) {
          if (error.message === 'TIMEOUT') {
              console.warn("Carregamento essencial demorou muito, liberando interface com dados parciais.");
          } else {
              console.error("Erro fatal ao carregar dados iniciais:", error);
              let errorType: 'network' | 'permission' | 'unknown' = 'unknown';
              let title = "Erro de Conexão";
              let message = error.message || "Erro desconhecido ao conectar com o servidor.";

              if (error.code === '42501') {
                  errorType = 'permission';
                  title = "Acesso Bloqueado (RLS)";
                  message = "Permissão negada pelo banco de dados. Verifique suas políticas de segurança.";
              } else if (error.message && (error.message.includes('fetch') || error.message.includes('network'))) {
                  errorType = 'network';
                  title = "Erro de Rede";
                  message = "Servidor do Supabase inalcançável. Verifique sua conexão com a internet.";
              }
              setConnectionError({ title, message, type: errorType });
          }
      } finally {
          // 2. LIBERA A TELA IMEDIATAMENTE
          setIsLoading(false);

          // 3. Busca histórico, mensagens, usuários e financeiro em background
          fetchSecondaryData();
      }
  };

  /**
   * LAZY LOADING DE HISTÓRICO (PARCEIRO)
   * Busca um bloco mais antigo de pedidos inativos (entregues/cancelados) e
   * concatena ao estado `orders` existente, sem duplicar itens já carregados.
   * Preparada para ser passada como prop ao `PartnerView` futuramente, para
   * paginação sob demanda no Kanban (ex: botão "Carregar mais antigos").
   */
  const loadMoreHistoricalOrders = async (offset: number, limit: number = 50) => {
      if (!currentUserRef.current || currentUserRef.current.role !== 'partner') return;

      try {
          const { data, error } = await supabase
              .from('orders')
              .select('*')
              .eq('companyId', currentUserRef.current.id)
              .in('status', ['delivered', 'cancelled'])
              .order('timestamp', { ascending: false })
              .range(offset, offset + limit - 1);

          if (error) throw error;
          if (!data || data.length === 0) return;

          const formattedBatch = data.map((o: any) => ({
              ...o,
              timestamp: new Date(o.timestamp)
          }));

          setOrders(prev => {
              const existingIds = new Set(prev.map(o => o.id));
              const newOnes = formattedBatch.filter(o => !existingIds.has(o.id));
              if (newOnes.length === 0) return prev;
              return [...prev, ...newOnes].sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
          });
      } catch (error) {
          console.error("Erro ao carregar histórico de pedidos mais antigos:", error);
      }
  };

  /**
   * RESSINCRONIZAÇÃO DOS PEDIDOS ATIVOS (rede de segurança do Realtime)
   * O WebSocket pode perder eventos (aba/celular em segundo plano, rede instável,
   * alta demanda). Esta função busca o estado real dos pedidos ativos no banco e
   * mescla no estado local, inclusive pedidos que saíram da lista de ativos
   * (entregues/cancelados em outro dispositivo).
   */
  const syncActiveOrders = async () => {
      const user = currentUserRef.current;
      if (!user || publicMenuCompanyId) return;

      const ACTIVE = ['pending', 'preparing', 'ready', 'waiting_courier', 'delivering', 'waiting_payment'];

      let query: any = supabase.from('orders').select('*').in('status', ACTIVE);
      if (user.role === 'partner') query = query.eq('companyId', user.id);
      else if (user.role === 'courier') {
          const cId = (user as any).companyId;
          if (!cId) return;
          query = query.eq('companyId', cId);
      } else if (user.role === 'client') query = query.eq('customerId', user.id);
      else return; // admin: sem polling

      try {
          const { data, error } = await query;
          if (error || !data) return;

          const fetchedIds = new Set<string>(data.map((o: any) => o.id));
          const staleIds = ordersRef.current
              .filter(o => ACTIVE.includes(o.status) && !fetchedIds.has(o.id) && !lockedOrders.current.has(o.id))
              .map(o => o.id);

          let extra: any[] = [];
          if (staleIds.length > 0) {
              const res = await supabase.from('orders').select('*').in('id', staleIds);
              if (!res.error && res.data) extra = res.data;
          }

          const fresh = [...data, ...extra].filter((o: any) => !lockedOrders.current.has(o.id));
          if (fresh.length === 0) return;

          setOrders(prev => {
              const map = new Map<string, Order>(prev.map(o => [o.id, o]));
              fresh.forEach((o: any) => {
                  const incoming = { ...o, timestamp: new Date(o.timestamp) } as Order;
                  const existing = map.get(o.id);
                  map.set(o.id, existing ? { ...existing, ...incoming } : incoming);
              });
              return Array.from(map.values()).sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
          });
      } catch (e) {
          console.warn("Falha na ressincronização de pedidos:", e);
      }
  };

  // Polling leve + ressincronização ao voltar para a aba/rede (cobre eventos perdidos do Realtime)
  useEffect(() => {
      if (!currentUser || publicMenuCompanyId) return;

      const onVisible = () => { if (document.visibilityState === 'visible') syncActiveOrders(); };
      const onOnline = () => syncActiveOrders();

      const interval = setInterval(() => {
          if (document.visibilityState === 'visible') syncActiveOrders();
      }, 15000);

      document.addEventListener('visibilitychange', onVisible);
      window.addEventListener('focus', onOnline);
      window.addEventListener('online', onOnline);

      return () => {
          clearInterval(interval);
          document.removeEventListener('visibilitychange', onVisible);
          window.removeEventListener('focus', onOnline);
          window.removeEventListener('online', onOnline);
      };
  }, [currentUser?.id, currentUser?.role]);

  /**
   * Finaliza sessão do usuário
   */
  const handleLogout = () => {
    console.log("Encerrando sessão...");
    setCurrentUser(null);
    try {
        localStorage.removeItem('chegoou_user');
    } catch (e) {
        console.error("Erro ao limpar sessão do localStorage:", e);
    }
  };

  /**
   * Gerencia login e unificação de contas (WhatsApp + Web)
   */
  const handleLogin = async (userAttempt: User) => {
    if (userAttempt.phone) {
        userAttempt.phone = normalizeWhatsApp(userAttempt.phone);
        
        if (userAttempt.phone.length < 12 && userAttempt.id.startsWith('u-')) {
            alert("Por favor, digite o seu número completo com o DDD (Ex: 81 99999-9999).");
            return;
        }
    }

    // Caso de Login via E-mail/Senha
    if (userAttempt.id === 'login_action') {
        try {
            const { data, error } = await supabase
                .from('users')
                .select('*')
                .eq('email', userAttempt.email)
                .eq('password', userAttempt.password)
                .single();
            
            if (error) {
                alert("Credenciais incorretas. Tente novamente.");
                return;
            }
            
            if (data) {
                setCurrentUser(data);
                if (!users.find(u => u.id === data.id)) setUsers([...users, data]);
            }
        } catch (e: any) {
            alert("Erro durante o login: " + e.message);
        }
    } 
    // Caso de Novo Cadastro / Login via Telefone
    else if (userAttempt.id.startsWith('u-')) {
        const { data: existingUser } = await supabase
            .from('users')
            .select('*')
            .eq('phone', userAttempt.phone)
            .single();

        if (existingUser) {
            // Unifica conta Web com conta WhatsApp existente
            const updatedData = {
                name: userAttempt.name,
                email: userAttempt.email,
                password: userAttempt.password,
                role: 'client' 
            };

            const { data: updatedRecord, error: updateError } = await supabase
                .from('users')
                .update(updatedData)
                .eq('id', existingUser.id)
                .select();

            if (updateError) {
                alert("Erro ao sincronizar sua conta: " + updateError.message);
                return;
            }

            if (updatedRecord) {
                setUsers(users.map(u => u.id === existingUser.id ? updatedRecord[0] : u));
                setCurrentUser(updatedRecord[0]);
                showInAppNotification("Bem-vindo de volta!", "Suas contas foram unificadas com sucesso.", "🤝");
            }
        } else {
            // Criação de conta totalmente nova
            const { data, error } = await supabase.from('users').insert([userAttempt]).select();
            if (error) {
                 alert("Erro ao criar perfil: " + error.message);
                 return;
            }
            if (data) {
                setUsers([...users, data[0]]);
                setCurrentUser(data[0]);
            }
        }
    }
  };
  
  /**
   * Atualiza dados cadastrais do usuário
   */
  const handleUpdateUser = async (updatedUser: User) => {
      if (updatedUser.phone) {
          updatedUser.phone = normalizeWhatsApp(updatedUser.phone);
          if (updatedUser.phone.length < 12) {
              alert("Número de telefone inválido.");
              return; 
          }
      }
      
      // A localização do cliente é gravada pelo n8n: regravar a antiga daqui faria ela parecer recém-enviada
      const { latitude: _la, longitude: _lo, locationReceivedAt: _lr, ...userToSave } = updatedUser as any;
      const { error } = await supabase.from('users').update(userToSave).eq('id', updatedUser.id);
      
      if (!error) {
        setUsers(users.map(u => u.id === updatedUser.id ? updatedUser : u));
        if (currentUser && currentUser.id === updatedUser.id) {
            setCurrentUser(updatedUser);
        }
      }
  };

    const handleSearchUsers = async (query: string): Promise<User[]> => {
    // remove caracteres que quebram o filtro .or() do PostgREST
    const q = query.trim().replace(/[%,()*\\]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!q) return [];

    const pattern = `%${q}%`;
    const { data, error } = await supabase
        .from('users')
        .select('*')
        .or(`name.ilike.${pattern},email.ilike.${pattern},phone.ilike.${pattern},id.ilike.${pattern}`)
        .order('name', { ascending: true })
        .limit(100);

    if (error) throw error;   // o AdminView mostra isso como ERRO, não como "não encontrado"
    return (data ?? []) as User[];
};

  /**
   * Remove usuário do sistema
   */
  const handleDeleteUser = async (userId: string) => {
      if (!window.confirm("Deseja realmente excluir este usuário?")) return;
      
      const { error } = await supabase.from('users').delete().eq('id', userId);
      if (!error) {
          setUsers(users.filter(u => u.id !== userId));
      }
  };

  /**
   * Cria ou atualiza empresa parceira
   */
  const handleUpsertCompany = async (company: Company) => {
      const { data, error } = await supabase.from('companies').upsert(company).select();
      if (!error && data) {
           setCompanies(prev => {
               const exists = prev.find(c => c.id === company.id);
               if (exists) return prev.map(c => c.id === company.id ? data[0] : c);
               return [...prev, data[0]];
           });
           showInAppNotification("Sucesso", "Dados da empresa atualizados.", "🏢");
      }
  };

  /**
   * Remove empresa parceira
   */
  const handleDeleteCompany = async (companyId: string) => {
      if (!window.confirm("Deseja excluir esta empresa?")) return;
      const { error } = await supabase.from('companies').delete().eq('id', companyId);
      if (!error) setCompanies(companies.filter(c => c.id !== companyId));
  };

  /**
   * Atualiza configurações globais (Taxas, Mínimos)
   */
  const handleUpdateGlobalSettings = (newSettings: typeof globalSettings) => {
      setGlobalSettings(newSettings);
      // Aplica taxa administrativa a todas as empresas vinculadas
      companies.forEach(async (c) => {
          await supabase.from('companies').update({ 
            serviceFeePercentage: newSettings.platformFee 
          }).eq('id', c.id);
      });
      setCompanies(prev => prev.map(c => ({ ...c, serviceFeePercentage: newSettings.platformFee })));
  };

  /**
   * Envia mensagem no chat do pedido
   */
  const handleSendMessage = async (orderId: string, text: string, senderId: string, role: 'client' | 'partner') => {
      const newMessageId = `msg-${Date.now()}`;
      const timestampIso = new Date().toISOString();
      
      const optimisticMessage: ChatMessage = {
          id: newMessageId,
          orderId,
          senderId,
          senderRole: role,
          text,
          timestamp: new Date(timestampIso)
      };

      // Update UI local imediatamente (Otimista)
      setChats(prev => {
          const currentChats = prev[orderId] || [];
          if (currentChats.some(m => m.id === newMessageId)) return prev;
          return {
              ...prev,
              [orderId]: [...currentChats, optimisticMessage]
          };
      });

      const payloadToInsert = {
          id: newMessageId,
          orderId,
          senderId,
          senderRole: role,
          text,
          timestamp: timestampIso
      };
      
      const { error } = await supabase.from('messages').insert([payloadToInsert]);
      if (error) {
          console.error("Falha ao persistir mensagem:", error);
      }
  };

  /**
   * Atualiza status de solicitação de saque (Admin)
   * Quando é uma solicitação de ENTREGADOR e é marcada como "paid",
   * damos baixa automaticamente nas corridas relacionadas
   * (courierPaid = true), pra carteira do entregador parar de contar
   * esse valor como pendente.
   */
  const handleUpdateWithdrawal = async (id: string, status: 'paid' | 'rejected') => {
      const { error } = await supabase.from('withdrawal_requests').update({ status }).eq('id', id);
      if (!error) {
          setWithdrawals(prev => prev.map(w => w.id === id ? { ...w, status } : w));

          if (status === 'paid') {
              const request = withdrawals.find(w => w.id === id);
              const relatedOrderIds: string[] = (request as any)?.relatedOrderIds || [];

              if (relatedOrderIds.length > 0) {
                  const { error: settleError } = await supabase
                      .from('orders')
                      .update({ courierPaid: true })
                      .in('id', relatedOrderIds);

                  if (!settleError) {
                      setOrders(prev => prev.map(o =>
                          relatedOrderIds.includes(o.id) ? ({ ...o, courierPaid: true } as any) : o
                      ));
                  } else {
                      console.error("Erro ao dar baixa nas corridas do saque:", settleError);
                  }
              }
          }
      }
  };

  /**
   * Solicitação de saque feita pelo ENTREGADOR a partir da Carteira.
   * Registra na mesma tabela `withdrawal_requests` usada pelas lojas,
   * marcando type: 'courier' e guardando quais corridas entram nesse
   * pedido (relatedOrderIds), pra dar baixa automática quando for pago.
   */
  const handleCourierRequestWithdrawal = async (
    courierId: string, 
    amount: number, 
    orderIds: string[],
    companyId?: string // <-- PARÂMETRO ADICIONADO
) => {
    if (amount <= 0 || orderIds.length === 0) {
        alert("Não há saldo pendente para solicitar.");
        return;
    }

    const alreadyPending = withdrawals.some(w => w.userId === courierId && w.status === 'pending');
    if (alreadyPending) {
        alert("Você já tem uma solicitação de saque pendente. Aguarde o pagamento antes de pedir novamente.");
        return;
    }

    const newRequest = {
        id: `wd-${Date.now()}`,
        userId: courierId,
        userName: currentUser?.name || 'Entregador', 
        userType: 'courier',                        
        amount: amount,
        status: 'pending',
        date: new Date().toISOString(),
        relatedOrderIds: orderIds,
        companyId: companyId || null, // <-- SALVA O ID NA SUA COLUNA companyId DO BANCO DE DADOS!
        bankInfo: `Chave Pix: ${currentUser?.pixKey || 'Não cadastrada'}` 
    };

    try {
        // 1. Grava diretamente no banco de dados na tabela de saques
        const { error } = await supabase
            .from('withdrawal_requests')
            .insert([newRequest]);

        if (error) {
            console.error("Erro ao salvar no banco:", error);
            alert("Erro ao enviar a solicitação para o banco de dados.");
            return;
        }

        // 2. Atualiza o estado interno do React local
        setWithdrawals(prev => prev.some(w => w.id === newRequest.id) ? prev : [newRequest as any, ...prev]);
        alert("Solicitação de saque enviada com sucesso! Aguarde a aprovação do restaurante.");

    } catch (err) {
        console.error("Erro na requisição de saque:", err);
        alert("Erro de conexão ao solicitar saque.");
    }
};

  /**
   * Realiza a criação do pedido e processa pagamento
   */
  const handlePlaceOrder = async (
      cartItems: any[], 
      companyId: string, 
      finalTotal: number, 
      deliveryMethod: 'delivery' | 'pickup', 
      serviceFee: number, 
      deliveryFee: number, 
      subtotal: number, 
      paymentMethod: 'cash' | 'card' | 'pix', 
      changeFor?: number, 
      couponCode?: string, 
      discountAmount?: number,
      guestData?: { name: string, phone: string, address: any, notes?: string }
  ): Promise<string | null> => {
    
    // 1. CORREÇÃO DO NOME E TELEFONE:
    // Identifica se quem está fazendo o pedido é um cliente real, um visitante (guestData),
    // ou se é você mesmo (dono da loja/admin) testando o próprio cardápio.
    const isTestingAsAdmin = currentUser && (currentUser.role === 'partner' || currentUser.role === 'admin');
    const isGuestCheckout = !!guestData || !currentUser || isTestingAsAdmin;

    const customerId = isGuestCheckout ? undefined : currentUser?.id;
    
    // Agora o sistema dá prioridade MÁXIMA ao que foi digitado na tela de checkout (guestData)
    const customerName = guestData?.name || (!isGuestCheckout ? currentUser?.name : 'Cliente Avulso');
    const rawPhone = guestData?.phone || (!isGuestCheckout ? currentUser?.phone : '');
    const customerPhone = normalizeWhatsApp(rawPhone);
    const deliveryAddress = guestData?.address || (!isGuestCheckout ? currentUser?.address : undefined);

    if (deliveryMethod === 'delivery' && !deliveryAddress) {
        alert("Erro: Por favor, informe um endereço de entrega válido.");
        return null;
    }
    
    const company = companies.find(c => c.id === companyId);
    if (!company) {
        alert("Erro: Empresa não identificada.");
        return null; 
    }

    // Pedido mínimo (apenas entrega) — valor específico de cada restaurante
    const companyMinOrder = Number((company as any).min_order_value) || 0;
    if (deliveryMethod === 'delivery' && companyMinOrder > 0 && subtotal < companyMinOrder) {
        alert(`Pedido mínimo para entrega: R$ ${companyMinOrder.toFixed(2)}.`);
        return null;
    }

    // Confere o estoque na hora de fechar (outro cliente pode ter levado o último)
    const stock = await fetchAvailability(companyId).catch(() => ({}));
    const missing = Object.entries(cartUsage(stock, products, cartItems))
        .filter(([id, quantity]) => quantity > sellLimit(stock, id))
        .map(([id]) => ({ id, name: products.find(p => p.id === id)?.name || 'Produto' }));
    if (missing.length > 0) {
        alert("Estoque insuficiente:\n" + missing.map(({ id, name }) => {
            const left = sellLimit(stock, id);
            return left > 0 ? `${name}: só temos ${left}` : `${name}: esgotado`;
        }).join("\n") + "\n\nAjuste sua sacola e tente de novo.");
        return null;
    }

    const FIXED_SERVICE_FEE = isGuestCheckout ? 0 : 0.49; 
    
    let repasseValue = 0;
    const subtotalAfterDiscount = subtotal - (discountAmount || 0);

    // Ajuste de repasse apenas se for pagamento via Cartão (Gateway)
    if (!isGuestCheckout) {
        if (paymentMethod === 'card') {
            if (company.deliveryType === 'own') {
                repasseValue = subtotalAfterDiscount + deliveryFee;
            } else {
                repasseValue = subtotalAfterDiscount;
            }
        } else {
            if (company.deliveryType === 'chegoou') {
                repasseValue = -1 * (deliveryFee + FIXED_SERVICE_FEE);
            } else {
                repasseValue = 0;
            }
        }
    }

    // 2. STATUS INICIAL DO PEDIDO
    // Cardápio digital (sempre envia guestData):
    //   - Pix  -> "Aguardando Pagamento" (restaurante confere o recebimento)
    //   - Dinheiro / Cartão (maquineta na entrega) -> "Pendente"
    // Fluxo logado (ClientView): mantém a regra anterior por causa do gateway de cartão.
    const isDigitalMenuOrder = !!guestData;
    const initialStatus: Order['status'] = isDigitalMenuOrder
        ? (paymentMethod === 'pix' ? 'waiting_payment' : 'pending')
        : ((paymentMethod === 'cash' || paymentMethod === 'pix') ? 'pending' : 'waiting_payment');

    const newOrder: Order & { customerNotes?: string | null } = {
        id: `ord-${Date.now()}`,
        companyId,
        companyName: company.name,
        customerId: customerId,
        customerName: customerName,
        customerPhone: customerPhone,
        items: cartItems.map((i: any) => ({
            productId: i.product.id,
            productName: i.product.name,
            quantity: i.quantity,
            price: i.finalPrice, 
            selectedOptions: i.selectedOptions
        })),
        total: finalTotal,
        subtotal: subtotal,
        deliveryFee: deliveryFee,
        serviceFee: FIXED_SERVICE_FEE, 
        deliveryMethod: deliveryMethod,
        paymentMethod: paymentMethod,
        changeFor: changeFor,
        status: initialStatus, // <-- Novo status aplicado aqui
        timestamp: new Date(),
        deliveryCode: customerPhone.slice(-4) || '0000',
        deliveryAddress: deliveryAddress,
        pickupAddress: company.address || { street: '', number: '', neighborhood: '', city: '', zipCode: '', lat: 0, lng: 0 },
        deliveryType: company.deliveryType,
        paymentStatus: 'pending',
        repasseValue: repasseValue,
        repasseStatus: isGuestCheckout ? 'ignored' : 'pending',
        couponCode: couponCode,
        discountAmount: discountAmount,
        // Observação digitada pelo cliente no cardápio digital (coluna orders."customerNotes")
        customerNotes: guestData?.notes?.trim() || null
    };

    const { error } = await supabase.from('orders').insert([newOrder]);
    
    if (error) {
        alert("Erro técnico ao registrar pedido: " + error.message);
        return null; 
    }

    // 3. CORREÇÃO DO "FAILED TO FETCH":
    // Só chama o sistema de pagamento externo se o método for CARTÃO. 
    // O Pix direto não usa gateway, então ele pula essa etapa e devolve sucesso na hora.
    if (!isGuestCheckout && paymentMethod === 'card') {
        try {
            const paymentResponse = await PaymentService.processPayment(
                finalTotal,
                paymentMethod,
                currentUser!, 
                `Pedido #${newOrder.id} - ${company.name}`,
                newOrder.id
            );

            if (paymentResponse.ticketUrl && !paymentResponse.copyPaste && !paymentResponse.qrCodeBase64) {
                window.location.assign(paymentResponse.ticketUrl);
                return newOrder.id; 
            }

            if (!paymentResponse.success) {
                alert("Pagamento negado: " + paymentResponse.message);
                await supabase.from('orders').update({ status: 'cancelled' }).eq('id', newOrder.id);
                return null; 
            }

        } catch (e: any) {
            alert("Falha crítica no checkout: " + (e.message || "Erro de conexão com o gateway."));
            return null; 
        }
    }

    // Se chegou até aqui, o pedido de Pix ou Dinheiro deu certo!
    showInAppNotification("Pedido Criado!", "Seu pedido foi enviado com sucesso!", "🍟");
    return newOrder.id; 
  };
  /**
   * Converte o pedido do banco no formato do acompanhamento do cliente.
   * Para o cliente, "aguardando pagamento" e "pendente" aparecem iguais ("Pendente"),
   * para ele não achar que o pagamento deu errado enquanto o restaurante confere.
   * `pixPending` indica que o pedido ainda está de fato em conferência de Pix
   * (usado só para exibir o QR Code).
   */
  const mapOrderToTracking = (data: any) => {
      if (!data) return null;
      if (data.status === 'delivered' || data.status === 'cancelled') return null;

      let trackingStatus: 'pending_payment' | 'preparing' | 'ready' | 'out_for_delivery' = 'preparing';
      if (data.status === 'waiting_payment' || data.status === 'pending') {
          trackingStatus = 'pending_payment';
      } else if (data.status === 'delivering') {
          trackingStatus = 'out_for_delivery';
      } else if (data.status === 'ready' || data.status === 'waiting_courier') {
          trackingStatus = 'ready';
      }

      return {
          id: data.id,
          total: data.total,
          paymentMethod: data.paymentMethod,
          customerName: data.customerName,
          status: trackingStatus,
          pixPending: data.paymentMethod === 'pix' && data.status === 'waiting_payment',
          timestamp: Date.now(), // injeta timestamp novo para prolongar cache
          items: (data.items || []).map((i: any) => ({
              name: i.productName,
              quantity: i.quantity,
              selectedOptions: i.selectedOptions
          }))
      };
  };

  /**
   * Busca pedido ativo pelo número do WhatsApp (Para Cardápio Digital Público)
   */
  const handleTrackByPhone = async (phone: string) => {
      const formattedPhone = normalizeWhatsApp(phone);

      const { data, error } = await supabase
          .from('orders')
          .select('*')
          .eq('customerPhone', formattedPhone)
          .in('status', ['waiting_payment', 'pending', 'preparing', 'ready', 'waiting_courier', 'delivering'])
          .order('timestamp', { ascending: false })
          .limit(1)
          .single();

      if (error || !data) return null;
      return mapOrderToTracking(data);
  };

  /**
   * Busca pedido ativo pelo ID (Para atualizar o status na tela de Rastreio)
   */
  const handleTrackOrderById = async (orderId: string) => {
      const { data, error } = await supabase
          .from('orders')
          .select('*')
          .eq('id', orderId)
          .single();

      if (error || !data) return null;
      return mapOrderToTracking(data);
  };

  /**
   * Atualiza status do pedido e processa estornos
   */
  const updateOrderStatus = async (orderId: string, status: Order['status']) => {
    // MUTEX/LOCK: Trava o pedido durante toda a operação de atualização
    // (otimista + persistência), impedindo que o polling sobrescreva a UI
    // com dados desatualizados antes do Supabase confirmar a mudança.
    lockedOrders.current.add(orderId);
    try {
      if (status === 'cancelled') {
          const orderToCancel = orders.find(o => o.id === orderId);
          
          // Estorno Automático para pagamentos digitais
          if (orderToCancel && orderToCancel.paymentId && orderToCancel.paymentMethod !== 'cash') {
              console.log("Iniciando processo de estorno para transação:", orderToCancel.paymentId);
              try {
                  const refundResult = await PaymentService.refundPayment(orderToCancel.paymentId);
                  if (refundResult.success) {
                      alert("Pedido cancelado e valor estornado com sucesso!");
                      setOrders(prev => prev.map(o => o.id === orderId ? { ...o, status, paymentStatus: 'refunded' } : o));
                      await supabase.from('orders').update({ status, paymentStatus: 'refunded' }).eq('id', orderId);
                      return;
                  } else {
                      alert("Pedido cancelado. Nota: O estorno automático falhou e deve ser verificado: " + refundResult.message);
                  }
              } catch (e) {
                  console.error("Falha no serviço de estorno:", e);
              }
          }
      }

      let updateData: Partial<Order> = { status };
      
      // Libera saldo para empresa se entregue (a baixa de estoque é feita por gatilho no banco)
      if (status === 'delivered') {
          updateData.repasseStatus = 'blocked'; // Fica em carência
          updateData.repasseDate = new Date().toISOString();
      }

      const previousOrder = ordersRef.current.find(o => o.id === orderId);
      setOrders(prev => prev.map(o => o.id === orderId ? { ...o, ...updateData } : o));
      const { error: updateError } = await supabase.from('orders').update(updateData).eq('id', orderId);
      if (updateError) {
          console.error("Falha ao salvar status do pedido:", updateError);
          // Reverte a UI para não mostrar um status que não foi gravado (e que os outros aparelhos nunca verão)
          if (previousOrder) {
              setOrders(prev => prev.map(o => o.id === orderId ? { ...o, status: previousOrder.status } : o));
          }
          alert("Não foi possível salvar a mudança de status. Verifique a conexão e tente novamente.");
      }
    } finally {
      // Libera o lock assim que a persistência (bem ou mal sucedida) terminar.
      lockedOrders.current.delete(orderId);
    }
  };

  /**
   * Atribui entregador ao pedido
   */
  const handleCourierAcceptOrder = async (orderId: string) => {
      if (!currentUser) return;

      // Trava de segurança: mesmo que a UI já filtre, garante que o entregador
      // só consiga aceitar corridas do restaurante ao qual está vinculado.
      const courierCompanyId = (currentUser as any).companyId;
      const targetOrder = ordersRef.current.find(o => o.id === orderId);
      if (!courierCompanyId || !targetOrder || (targetOrder as any).companyId !== courierCompanyId) {
          alert("Você não está vinculado a este restaurante e não pode aceitar esta corrida.");
          return;
      }

      const updateData: { status: Order['status']; courierId: string } = {
          status: 'delivering',
          courierId: currentUser.id
      };

      // Só aceita se ainda estiver livre: dois entregadores podem tocar ao mesmo tempo
      const { data, error } = await supabase.from('orders').update(updateData).eq('id', orderId).eq('status', 'waiting_courier').select('id');
      if (error || !data?.length) {
          alert(error ? "Não foi possível aceitar. Verifique a conexão e tente de novo." : "Outro entregador já pegou esta corrida.");
          syncActiveOrders();
          return;
      }
      setOrders(prev => prev.map(o => o.id === orderId ? { ...o, ...updateData } : o));
  };

  /**
   * Entregador marca (ou desfaz) a entrega ao cliente. Só grava a hora: o pedido continua
   * "Em Entrega" até o restaurante acertar o pagamento e concluir.
   * Quem define a hora é o banco (gatilho em 20261231_entregue_pelo_entregador.sql).
   */
  const handleCourierDelivered = async (orderId: string, delivered: boolean): Promise<boolean> => {
      if (!currentUser) return false;
      const { data, error } = await supabase.from('orders')
          .update({ courierDeliveredAt: delivered ? new Date().toISOString() : null })
          .eq('id', orderId).eq('courierId', currentUser.id).eq('status', 'delivering')
          .select('id, courierDeliveredAt');
      if (error || !data?.length) {
          if (error) console.error("Falha ao marcar entrega:", error);
          alert(error ? "Não foi possível salvar. Verifique a conexão e tente de novo." : "Este pedido não está mais na sua rota.");
          syncActiveOrders();
          return false;
      }
      setOrders(prev => prev.map(o => o.id === orderId ? { ...o, courierDeliveredAt: data[0].courierDeliveredAt } : o));
      return true;
  };

  /** Troca a forma de pagamento pelo Kanban. Só mexe nessas duas colunas. */
  const handleChangePaymentMethod = async (orderId: string, paymentMethod: 'cash' | 'pix' | 'card', changeFor: number | null): Promise<boolean> => {
      const { data, error } = await supabase.from('orders').update({ paymentMethod, changeFor }).eq('id', orderId).select('id');
      if (error || !data?.length) {
          console.error("Falha ao trocar forma de pagamento:", error);
          alert("Não foi possível trocar a forma de pagamento. Verifique a conexão e tente de novo.");
          return false;
      }
      setOrders(prev => prev.map(o => o.id === orderId ? { ...o, paymentMethod, changeFor: changeFor ?? undefined } : o));
      return true;
  };

  /**
   * Cancelamento solicitado pelo usuário ou restaurante
   */
  const handleCancelOrder = async (orderId: string) => {
      const order = orders.find(o => o.id === orderId);
      if (!order || !currentUser) return;

      if (currentUser.role === 'client') {
          // Clientes só cancelam se não estiver em preparo
          if (order.status !== 'pending' && order.status !== 'waiting_payment') {
              alert("O restaurante já iniciou o preparo. Por favor, entre em contato via chat para solicitar cancelamento.");
              return;
          }
      }
      
      if (window.confirm("Deseja cancelar este pedido? Pagamentos online serão estornados.")) {
          await updateOrderStatus(orderId, 'cancelled');
      }
  };
  
  /**
   * Atualização total de objeto de pedido (Admin/Parceiro)
   */
  const handleUpdateFullOrder = async (updatedOrder: Order) => {
    setOrders(prev => prev.map(o => o.id === updatedOrder.id ? updatedOrder : o));
    // courierDeliveredAt pertence ao app do entregador; delivery*/locationSource ao banco e à busca de endereço; etiqueta_impressa* e comanda_impressa* pertencem ao agente de impressão: nunca regravar com o valor (possivelmente velho) do estado local
    const { etiqueta_impressa: _e1, etiqueta_impressa_em: _e2, comanda_impressa: _e3, comanda_impressa_em: _e4, courierDeliveredAt: _e5, deliveryLat: _e6, deliveryLng: _e7, locationSource: _e8, tripId: _e9, tripStop: _e10, dispatchSkipped: _e11, rushWith: _e12, promisedMinutes: _e13, travelMinutes: _e14, ...orderToSave } = updatedOrder as any;
    const { error } = await supabase.from('orders').update(orderToSave).eq('id', updatedOrder.id);
    if (error) {
        console.error("Falha ao salvar pedido:", error);
        alert("Não foi possível salvar o pedido. Verifique a conexão e tente novamente.");
        syncActiveOrders();
    }
  };

  /**
   * Alterna a flag "pay" (Acerto de Caixa) de um pedido — usado pelo botão
   * rápido no OrderCard do restaurante para marcar/desmarcar um pedido como
   * pago/acertado sem precisar abrir o modal de edição completo.
   */
  const handleTogglePayment = async (orderId: string, newStatus: boolean) => {
    setOrders(prev => prev.map(o => o.id === orderId ? { ...o, pay: newStatus } : o));
    const { error } = await supabase.from('orders').update({ pay: newStatus }).eq('id', orderId);
    if (error) {
        console.error("Erro ao atualizar status de pagamento (Acerto de Caixa):", error);
        // Reverte o estado local em caso de falha na persistência
        setOrders(prev => prev.map(o => o.id === orderId ? { ...o, pay: !newStatus } : o));
    }
  };

  /**
   * Exclusão física de pedido (Apenas Admin)
   */
  const handleDeleteOrder = async (orderId: string) => {
    if (!window.confirm("Atenção Admin: Excluir um pedido é uma ação irreversível. Continuar?")) return;
    setOrders(prev => prev.filter(o => o.id !== orderId));
    await supabase.from('orders').delete().eq('id', orderId);
  };

  /**
   * Criação de novo produto no cardápio
   */
  const handleAddProduct = async (newProduct: Product): Promise<boolean> => {
      const payload = prepareProductPayload(newProduct);
      const { data, error } = await supabase.from('products').insert([payload]).select();
      if (!error && data) {
          setProducts([...products, data[0]]);
          showInAppNotification("Item Adicionado", "Produto salvo com sucesso.", "📦");
      }
      if (error) console.error("Erro ao criar produto:", error);
      return !error;
  };

  /**
   * Atualização de produto existente
   */
  const handleUpdateProduct = async (updatedProduct: Product): Promise<boolean> => {
      const payload = prepareProductPayload(updatedProduct);
      const { error } = await supabase.from('products').update(payload).eq('id', updatedProduct.id);
      if (!error) {
          setProducts(prev => prev.map(p => p.id === updatedProduct.id ? updatedProduct : p));
      }
      if (error) console.error("Erro ao atualizar produto:", error);
      return !error;
  };

  /**
   * Trava do produto: grava só a disponibilidade, para não devolver grupos antigos por cima dos itens em falta
   */
  const handleSetProductAvailable = async (productId: string, isAvailable: boolean): Promise<boolean> => {
      const { data, error } = await supabase.from('products').update({ isAvailable }).eq('id', productId).select('id');
      if (error || !data?.length) { console.error("Erro ao mudar a disponibilidade:", error); return false; }
      setProducts(prev => prev.map(p => p.id === productId ? { ...p, isAvailable } : p));
      return true;
  };

  /**
   * Trava de um item de grupo (sabor, adicional). Parte do que está no banco, porque outro aparelho pode ter mudado.
   */
  const handleSetOptionAvailable = async (name: string, available: boolean, productIds: string[]): Promise<boolean> => {
      const { data, error } = await supabase.from('products').select('id, groups').in('id', productIds);
      if (error || !data?.length) { console.error("Erro ao ler os grupos:", error); return false; }
      const results = await Promise.all(data.map(row =>
          supabase.from('products').update({ groups: withOption(row.groups, name, available) }).eq('id', row.id).select('id')));
      const saved = data.filter((_, i) => !results[i].error && results[i].data?.length).map(row => String(row.id));
      setProducts(prev => prev.map(p => saved.includes(String(p.id)) ? { ...p, groups: withOption(p.groups, name, available) } : p));
      return saved.length === productIds.length;
  };

  /**
   * Antes de fechar o pedido do cliente: o que acabou desde que ele abriu o cardápio. Sem resposta do banco, não trava a venda.
   */
  const findGoneItems = async (cart: any[]): Promise<string[]> => {
      const companyId = cart[0]?.product?.companyId;
      if (!companyId) return [];
      try {
          const { data, error } = await withTimeout(Promise.resolve(supabase.from('products').select('*').eq('companyId', companyId)), 5000);
          if (error || !data?.length) return [];
          const gone = goneFromMenu(data as Product[], cart.map(i => ({ productId: i.product.id, productName: i.product.name, options: i.selectedOptions || [] })));
          if (gone.length) {
              const fresh = await enrichProductsWithIngredients(data as Product[]);
              setProducts(prev => [...prev.filter(p => String(p.companyId) !== String(companyId)), ...fresh]);
          }
          return gone;
      } catch { return []; }
  };

  /**
   * Remove produto do cardápio
   */
  const handleDeleteProduct = async (productId: string) => {
      if (!window.confirm("Excluir este produto do cardápio?")) return;
      const { error } = await supabase.from('products').delete().eq('id', productId);
      if (!error) setProducts(prev => prev.filter(p => p.id !== productId));
  };
  
  /**
   * Atualiza dados da empresa parceira
   */
  const handleUpdateCompany = async (companyId: string, data: Partial<Company>) => {
      const { error } = await supabase.from('companies').update(data).eq('id', companyId);
      if(!error) {
        setCompanies(prevCompanies => 
            prevCompanies.map(c => c.id === companyId ? {...c, ...data} : c)
        );
      }
  };

  /**
   * Cadastro de novos endereços salvos
   */
  const handleAddAddress = (address: Address) => {
      if (!currentUser) return;
      const updatedUser = { 
        ...currentUser, 
        address: address, 
        savedAddresses: [...(currentUser.savedAddresses || []), address] 
      };
      handleUpdateUser(updatedUser);
      showInAppNotification("Endereço salvo!", "Localização definida como padrão.", "📍");
  };

  /**
   * Remoção de endereços salvos
   */
  const handleRemoveAddress = (index: number) => {
      if (!currentUser || !currentUser.savedAddresses) return;
      const updatedAddresses = [...currentUser.savedAddresses];
      updatedAddresses.splice(index, 1);
      handleUpdateUser({ ...currentUser, savedAddresses: updatedAddresses });
  };

  /**
   * Adiciona cartão de crédito à carteira digital
   */
  const handleAddCard = (card: CreditCard) => {
      if (!currentUser) return;
      const updatedUser = { 
        ...currentUser, 
        savedCards: [...(currentUser.savedCards || []), card] 
      };
      handleUpdateUser(updatedUser);
      showInAppNotification("Cartão salvo", "Método de pagamento adicionado.", "💳");
  };

  /**
   * Remove cartão da carteira
   */
  const handleRemoveCard = (index: number) => {
      if (!currentUser || !currentUser.savedCards) return;
      const updatedCards = [...currentUser.savedCards];
      updatedCards.splice(index, 1);
      handleUpdateUser({ ...currentUser, savedCards: updatedCards });
  };

  // ---------------------------------------------------------------------------
  // LÓGICA DE RENDERIZAÇÃO
  // ---------------------------------------------------------------------------

  /**
   * Cardápio Digital Público (Acesso via /cardapio/:companyId)
   * Não exige login e não depende do carregamento do painel (isLoading).
   * Usa seu próprio estado (isMenuLoading/menuError) para abrir o mais
   * rápido possível, com apenas 2 consultas em paralelo.
   */
  if (publicMenuCompanyId) {
      if (isMenuLoading) {
          return (
              <div className="flex flex-col h-screen w-full items-center justify-center bg-white gap-4">
                  <Loader2 className="w-12 h-12 text-red-600 animate-spin" />
                  <p className="text-gray-500 font-medium">Carregando cardápio...</p>
              </div>
          );
      }

      if (menuError) {
          return (
              <div className="h-screen w-full flex flex-col items-center justify-center bg-white p-8 text-center">
                  <div className="bg-red-50 p-6 rounded-full mb-6">
                    <AlertCircle className="w-16 h-16 text-red-600 mx-auto" />
                  </div>
                  <h2 className="text-2xl font-black text-gray-900 uppercase tracking-tighter">
                    Erro ao carregar
                  </h2>
                  <p className="text-gray-500 mt-4 max-w-sm font-medium">{menuError}</p>
                  <button
                    onClick={() => fetchPublicMenuData()}
                    className="mt-10 bg-red-600 text-white px-10 py-4 rounded-2xl font-black shadow-lg shadow-red-200 hover:scale-105 active:scale-95 transition-all"
                  >
                      TENTAR NOVAMENTE
                  </button>
              </div>
          );
      }

      const publicMenuCompany = companies.find(c => c.id === publicMenuCompanyId);

      if (!publicMenuCompany) {
          return (
              <div className="h-screen w-full flex flex-col items-center justify-center bg-white p-8 text-center">
                  <div className="bg-gray-50 p-6 rounded-full mb-6">
                    <Store className="w-16 h-16 text-gray-300 mx-auto" />
                  </div>
                  <h2 className="text-2xl font-black text-gray-900 uppercase tracking-tighter">
                    Loja não encontrada
                  </h2>
                  <p className="text-gray-500 mt-4 max-w-sm font-medium">
                    O cardápio que você está procurando não existe ou não está mais disponível.
                  </p>
              </div>
          );
      }

      return (
          <Suspense fallback={
              <div className="flex flex-col h-screen w-full items-center justify-center bg-white gap-4">
                  <Loader2 className="w-12 h-12 text-red-600 animate-spin" />
                  <p className="text-gray-500 font-medium">Carregando cardápio...</p>
              </div>
          }>
              <DigitalMenuView
                  company={publicMenuCompany}
                  products={menuProducts.filter(p => p.companyId === publicMenuCompany.id)}
                  findGoneItems={findGoneItems}
                  onPlaceOrder={handlePlaceOrder}
                  onTrackOrderByPhone={handleTrackByPhone}
                  onTrackOrderById={handleTrackOrderById}
              />
          </Suspense>
      );
  }

  /**
   * Tela de Autenticação
   * Renderizada IMEDIATAMENTE, sem esperar o carregamento do painel
   * (companies/products/orders/users/etc. seguem carregando em segundo
   * plano via fetchInitialData). O login em si consulta o Supabase
   * diretamente em handleLogin, então não depende desses dados.
   */
  if (!currentUser) {
    return (
        <AuthView 
            onLogin={handleLogin} 
            existingUsers={users} 
        />
    );
  }

  /**
   * Tela de carregamento do painel (só aparece DEPOIS do login, e só se
   * os dados do painel ainda não tiverem terminado de carregar em segundo
   * plano — normalmente já estarão prontos nesse ponto).
   */
  if (isLoading) {
      return (
          <div className="h-screen w-full flex flex-col items-center justify-center bg-gray-50">
              <Loader2 className="w-12 h-12 text-red-600 animate-spin mb-6" />
              <p className="text-gray-600 font-bold text-lg animate-pulse">
                Carregando Chegoou...
              </p>
          </div>
      );
  }

  /**
   * Tela de erro de conexão com Supabase
   */
  if (connectionError) {
      return (
          <div className="h-screen w-full flex flex-col items-center justify-center bg-white p-8 text-center">
              <div className="bg-red-50 p-6 rounded-full mb-6">
                <AlertCircle className="w-16 h-16 text-red-600 mx-auto" />
              </div>
              <h2 className="text-2xl font-black text-gray-900 uppercase tracking-tighter">
                {connectionError.title}
              </h2>
              <p className="text-gray-500 mt-4 max-w-sm font-medium">
                {connectionError.message}
              </p>
              <button 
                onClick={() => window.location.reload()} 
                className="mt-10 bg-red-600 text-white px-10 py-4 rounded-2xl font-black shadow-lg shadow-red-200 hover:scale-105 active:scale-95 transition-all"
              >
                  TENTAR NOVAMENTE
              </button>
          </div>
      );
  }

  /**
   * UI DA NOTIFICAÇÃO VISUAL INTERNA (TOAST)
   * Centralizada no topo para máxima visibilidade
   */
  const NotificationToast = inAppNotification && (
      <div className="fixed top-6 left-0 right-0 z-[99999] flex justify-center pointer-events-none px-6">
          <div className="bg-white/95 backdrop-blur-md rounded-3xl shadow-[0_20px_50px_rgba(0,0,0,0.15)] border border-white/20 p-5 flex items-center gap-5 animate-slide-up w-full max-w-md pointer-events-auto ring-1 ring-black/5">
              <div className="bg-red-600 text-3xl p-3 rounded-2xl shrink-0 flex items-center justify-center h-14 w-14 shadow-lg shadow-red-100">
                  {inAppNotification.icon}
              </div>
              <div className="overflow-hidden">
                  <h4 className="font-black text-gray-900 text-sm uppercase tracking-tight truncate">
                    {inAppNotification.title}
                  </h4>
                  <p className="text-xs text-gray-500 font-bold leading-tight mt-1">
                    {inAppNotification.message}
                  </p>
              </div>
          </div>
      </div>
  );

  /**
   * BOTÃO DE INSTALAÇÃO PWA (CUSTOMIZADO)
   */
  const InstallPWAButton = deferredPrompt && (
      <button
        onClick={handleInstall}
        className="fixed bottom-24 right-6 z-[100] bg-red-600 text-white px-5 py-3 rounded-full shadow-2xl flex items-center gap-3 animate-bounce hover:scale-105 active:scale-95 transition-all border-2 border-white"
      >
          <Download className="w-5 h-5" />
          <span className="font-black text-xs uppercase tracking-widest">Instalar App</span>
      </button>
  );

  // SELEÇÃO DE VIEW POR PERFIL
  let ViewToRender;
  
  switch (currentUser.role) {
    case 'admin':
        ViewToRender = <AdminView 
            users={users} 
            setUsers={setUsers} 
            companies={companies} 
            setCompanies={setCompanies} 
            orders={orders} 
            withdrawals={withdrawals}
            onUpdateWithdrawal={handleUpdateWithdrawal}
            onLogout={handleLogout}
            globalSettings={globalSettings} 
            onUpdateSettings={handleUpdateGlobalSettings}
            onUpdateUser={handleUpdateUser}
            onDeleteUser={handleDeleteUser}
            onUpsertCompany={handleUpsertCompany}
            onDeleteCompany={handleDeleteCompany}
            onSearchUsers={handleSearchUsers}
        />;
        break;
    
    case 'partner':
        const myCompany = myPartnerCompany;

        if (!myCompany) {
            ViewToRender = (
                <div className="h-screen flex flex-col items-center justify-center p-10 text-center">
                    <Database className="w-16 h-16 text-gray-300 mb-4" />
                    <h3 className="text-xl font-bold">Loja não vinculada.</h3>
                    <p className="text-gray-500 text-sm mt-2">Sua conta não possui uma empresa associada no momento.</p>
                    <button onClick={handleLogout} className="mt-8 bg-black text-white px-8 py-3 rounded-xl font-bold">Sair</button>
                </div>
            );
        } else if (/^\/cozinha\/?$/.test(window.location.pathname)) {
            ViewToRender = <KitchenScreen company={myCompany} orders={partnerOrders} updateOrderStatus={updateOrderStatus} />;
        } else if (/^\/painel\/?$/.test(window.location.pathname)) {
            ViewToRender = <PanelScreen company={myCompany} orders={partnerOrders} />;
        } else {
            ViewToRender = <PartnerView 
                company={myCompany} 
                orders={partnerOrders} 
                products={partnerProducts} 
                updateOrderStatus={updateOrderStatus}
                updateCompany={(data) => handleUpdateCompany(myCompany.id, data)}
                onAddProduct={handleAddProduct}
                onUpdateProduct={handleUpdateProduct} 
                onSetProductAvailable={handleSetProductAvailable}
                onSetOptionAvailable={handleSetOptionAvailable}
                onDeleteProduct={handleDeleteProduct} 
                onLogout={handleLogout}
                chats={chats}
                onSendMessage={handleSendMessage}
                onUpdateFullOrder={handleUpdateFullOrder}
                onDeleteOrder={handleDeleteOrder}
                onTogglePayment={handleTogglePayment}
                onChangePaymentMethod={handleChangePaymentMethod}
                accountSecret={currentUser.password || ''}
            />;
        }
        break;
    case 'courier':
        ViewToRender = <CourierView 
            courier={currentUser} 
            availableOrders={orders} 
            acceptOrder={handleCourierAcceptOrder}
            markDelivered={handleCourierDelivered}
            onLogout={handleLogout}
            withdrawals={withdrawals.filter(w => w.userId === currentUser.id)}
            onRequestWithdrawal={handleCourierRequestWithdrawal}
        />;
        break;

    case 'client':
    default:
        ViewToRender = <ClientView 
            user={currentUser} 
            companies={companies} 
            products={menuProducts}
            findGoneItems={findGoneItems}
            onPlaceOrder={handlePlaceOrder}
            onLogout={handleLogout}
            orders={orders} 
            coupons={coupons}
            onUpdateUser={handleUpdateUser}
            chats={chats}
            onSendMessage={handleSendMessage}
            onAddAddress={handleAddAddress}
            onRemoveAddress={handleRemoveAddress}
            onAddCard={handleAddCard}
            onRemoveCard={handleRemoveCard}
            onCancelOrder={handleCancelOrder} 
        />;
        break;
  }

  // COMPOSIÇÃO FINAL DA UI
  // COMPOSIÇÃO FINAL DA UI
  return (
      <div className="antialiased font-sans select-none">
        {NotificationToast}
        {InstallPWAButton}
        <main className="min-h-screen bg-white relative overflow-x-hidden">
            <Suspense fallback={
                <div className="flex flex-col h-screen w-full items-center justify-center bg-white gap-4">
                    <Loader2 className="w-12 h-12 text-red-600 animate-spin" />
                    <p className="text-gray-500 font-medium">Iniciando Chegoou...</p>
                </div>
            }>
                {ViewToRender}
            </Suspense>
        </main>
      </div>
  );
};

/** Cardápio de uma loja para o tablet da mesa */
const loadTableProducts = async (companyId: string): Promise<Product[]> => {
    const { data, error } = await supabase.from('products').select('*').eq('companyId', companyId);
    if (error) throw error;
    return customerMenu(await enrichProductsWithIngredients(data || []));
};

/** O tablet da mesa (/mesa/:loja/:mesa) não usa login nem carrega nada do painel. */
const Root: React.FC = () => {
    const table = window.location.pathname.match(/^\/mesa\/([^/]+)\/([^/]+)/);
    if (!table) return <App />;
    return (
        <Suspense fallback={<div className="min-h-screen flex items-center justify-center"><Loader2 className="w-12 h-12 text-red-600 animate-spin" /></div>}>
            <TableKioskView companyId={decodeURIComponent(table[1])} tableId={decodeURIComponent(table[2])} loadProducts={loadTableProducts} />
        </Suspense>
    );
};
export default Root;
