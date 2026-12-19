import { mysqlTable, int, varchar, text, decimal, mysqlEnum, timestamp, boolean, json } from "drizzle-orm/mysql-core";

export const users = mysqlTable("users", {
  id: int("id").primaryKey().autoincrement(),
  name: varchar("name", { length: 191 }).notNull(),
  email: varchar("email", { length: 191 }).notNull().unique(),
  password: varchar("password", { length: 255 }).notNull(),
  role: varchar("role", { length: 50 }).default("editor").notNull(),
  avatar: varchar("avatar", { length: 500 }),
  status: mysqlEnum("status", ["active", "inactive", "suspended"]).default("active").notNull(),
  permissions: json("permissions").$type<Record<string, { view?: boolean; create?: boolean; edit?: boolean; delete?: boolean }>>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export const products = mysqlTable("products", {
  id: int("id").primaryKey().autoincrement(),
  title: varchar("title", { length: 191 }).notNull(),
  slug: varchar("slug", { length: 191 }),
  category: varchar("category", { length: 100 }).notNull(),
  sisterConcernId: int("sister_concern_id"),
  productCategoryId: int("product_category_id"),
  productSubCategoryId: int("product_sub_category_id"),
  productTreeCategoryId: int("product_tree_category_id"),
  productBrandId: int("product_brand_id"),
  productModelId: int("product_model_id"),
  sku: varchar("sku", { length: 100 }),
  price: decimal("price", { precision: 12, scale: 2 }).default("0.00").notNull(),
  purchasePrice: decimal("purchase_price", { precision: 12, scale: 2 }).default("0.00").notNull(),
  sellingPrice: decimal("selling_price", { precision: 12, scale: 2 }).default("0.00").notNull(),
  stock: int("stock").default(0).notNull(),
  status: mysqlEnum("status", ["published", "draft", "archived"]).default("published").notNull(),
  features: json("features").$type<string[]>(),
  description: text("description"),
  image: varchar("image", { length: 500 }),
  galleryImages: json("gallery_images").$type<string[]>(),
  datasheetPdf: varchar("datasheet_pdf", { length: 500 }),
  datasheetSpecs: json("datasheet_specs").$type<Array<{ id: string; key: string; hasValues: boolean; values: [string, string, string] }>>(),
  brochures: json("brochures").$type<Array<{ id: string; title: string; pdfUrl: string; fileSize?: string }>>(),
  isFeatured: boolean("is_featured").default(false).notNull(),
  isUpcoming: boolean("is_upcoming").default(false).notNull(),
  translations: json("translations").$type<{ bn?: { title?: string; description?: string; features?: string[] } }>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export const inquiries = mysqlTable("inquiries", {
  id: int("id").primaryKey().autoincrement(),
  name: varchar("name", { length: 191 }).notNull(),
  email: varchar("email", { length: 191 }).notNull(),
  phone: varchar("phone", { length: 50 }),
  subject: varchar("subject", { length: 191 }).notNull(),
  message: text("message").notNull(),
  status: mysqlEnum("status", ["pending", "contacted", "resolved"]).default("pending").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const activityLogs = mysqlTable("activity_logs", {
  id: int("id").primaryKey().autoincrement(),
  userId: int("user_id"),
  userName: varchar("user_name", { length: 191 }),
  action: varchar("action", { length: 191 }).notNull(),
  details: text("details"),
  ipAddress: varchar("ip_address", { length: 100 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Dedicated Board of Members Collection
export const boardMembers = mysqlTable("board_members", {
  id: int("id").primaryKey().autoincrement(),
  name: varchar("name", { length: 191 }).notNull(),
  designation: varchar("designation", { length: 191 }).notNull(),
  tag: varchar("tag", { length: 100 }),
  image: varchar("image", { length: 500 }),
  bio: text("bio"),
  displayInWebsite: boolean("display_in_website").default(true).notNull(),
  showInAboutPage: boolean("show_in_about_page").default(false).notNull(),
  smallTitle: varchar("small_title", { length: 255 }),
  pillTextOnImage: varchar("pill_text_on_image", { length: 255 }),
  bottomRightPillText: varchar("bottom_right_pill_text", { length: 255 }),
  designationAndCompany: varchar("designation_and_company", { length: 255 }),
  bigSizeQuote: text("big_size_quote"),
  smallSizeQuote: text("small_size_quote"),
  normalSizeQuote: text("normal_size_quote"),
  orderIndex: int("order_index").default(0).notNull(),
  translations: json("translations").$type<any>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// Full About Page Customization Settings
export const aboutPageSettings = mysqlTable("about_page_settings", {
  id: int("id").primaryKey().autoincrement(),
  discoverSection: json("discover_section").$type<any>(),
  chairmanMessageSection: json("chairman_message_section").$type<any>(),
  boardOfDirectorsSection: json("board_of_directors_section").$type<any>(),
  ourStorySection: json("our_story_section").$type<any>(),
  directionPurposeSection: json("direction_purpose_section").$type<any>(),
  strategicPillarsSection: json("strategic_pillars_section").$type<any>(),
  peopleValuesSection: json("people_values_section").$type<any>(),
  efficiencyCertificatesSection: json("efficiency_certificates_section").$type<any>(),
  factorySection: json("factory_section").$type<any>(),
  carbonFreeFutureSection: json("carbon_free_future_section").$type<any>(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// Full Homepage CMS Settings
export const homepageSettings = mysqlTable("homepage_settings", {
  id: int("id").primaryKey().autoincrement(),
  sliderSection: json("slider_section").$type<any>(),
  serviceCards: json("service_cards").$type<any>(),
  runningText: json("running_text").$type<any>(),
  aboutSection: json("about_section").$type<any>(),
  counterSection: json("counter_section").$type<any>(),
  whyChooseUsSection: json("why_choose_us_section").$type<any>(),
  workingProcessSection: json("working_process_section").$type<any>(),
  solutionsSection: json("solutions_section").$type<any>(),
  faqSection: json("faq_section").$type<any>(),
  testimonialSection: json("testimonial_section").$type<any>(),
  servicesHeader: json("services_header").$type<any>(),
  boardOfDirectorsSection: json("board_of_directors_section").$type<any>(),
  projectsSection: json("projects_section").$type<any>(),
  sisterConcernSection: json("sister_concern_section").$type<any>(),
  productsSection: json("products_section").$type<any>(),
  newsAndBlogSection: json("news_and_blog_section").$type<any>(),
  sectionVisibility: json("section_visibility").$type<any>(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// Services Catalog with dynamic architecture cards
export const services = mysqlTable("services", {
  id: int("id").primaryKey().autoincrement(),
  slug: varchar("slug", { length: 191 }).notNull().unique(),
  title: varchar("title", { length: 191 }).notNull(),
  shortDescription: text("short_description"),
  tags: json("tags").$type<string[]>(),
  heroImage: varchar("hero_image", { length: 500 }),
  cards: json("cards").$type<Array<{
    id?: string;
    phase_tag?: string;
    title: string;
    description?: string;
    bullet_points?: string[];
    image?: string;
  }>>(),
  hardwareCard: json("hardware_card").$type<{
    title?: string;
    description?: string;
    button_text?: string;
    button_color?: string;
    card_color?: string;
  }>(),
  consultationCard: json("consultation_card").$type<{
    title?: string;
    description?: string;
    button_text?: string;
    button_color?: string;
    card_color?: string;
  }>(),
  faqs: json("faqs").$type<Array<{ question: string; answer: string }>>(),
  status: mysqlEnum("status", ["published", "draft"]).default("published").notNull(),
  orderIndex: int("order_index").default(0).notNull(),
  translations: json("translations").$type<{ bn?: { title?: string; short_description?: string } }>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// Services Page CMS (Hero section, section header)
export const servicesPageSettings = mysqlTable("services_page_settings", {
  id: int("id").primaryKey().autoincrement(),
  heroSmallTitle: varchar("hero_small_title", { length: 191 }),
  heroTitle: varchar("hero_title", { length: 191 }),
  heroTitleStyle: varchar("hero_title_style", { length: 191 }),
  heroDescription: text("hero_description"),
  heroImage: varchar("hero_image", { length: 500 }),
  highlights: json("highlights").$type<string[]>(),
  sectionTitle: varchar("section_title", { length: 191 }),
  sectionSubtitle: text("section_subtitle"),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// Project Categories
export const projectCategories = mysqlTable("project_categories", {
  id: int("id").primaryKey().autoincrement(),
  name: varchar("name", { length: 191 }).notNull(),
  status: boolean("status").default(true).notNull(),
  showInWebsite: boolean("show_in_website").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// Projects / Portfolio Archive
export const projects = mysqlTable("projects", {
  id: int("id").primaryKey().autoincrement(),
  slug: varchar("slug", { length: 191 }).unique(),
  projectCategoryId: int("project_category_id"),
  label: varchar("label", { length: 191 }),
  bigTitle: varchar("big_title", { length: 255 }).notNull(),
  descriptionCards: json("description_cards").$type<Array<{ title: string; subtitle: string }>>(),
  detailsCard: json("details_card").$type<Array<{
    image?: string | null;
    label?: string | null;
    label_color?: string | null;
    title?: string | null;
    description_1?: string | null;
    description_2?: string | null;
    bullet_points?: Array<{ icon?: string | null; icon_color?: string | null; text: string }>;
    image_left?: boolean;
  }>>(),
  faqIcon: varchar("faq_icon", { length: 100 }),
  faqTitle: varchar("faq_title", { length: 191 }),
  faqDescription: text("faq_description"),
  faqQuestions: json("faq_questions").$type<Array<{ question: string; answer: string }>>(),
  status: mysqlEnum("status", ["published", "draft"]).default("published").notNull(),
  orderIndex: int("order_index").default(0).notNull(),
  translations: json("translations").$type<{ bn?: { big_title?: string; label?: string; description?: string } }>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// Projects Archive Page Hero Header CMS
export const projectsPageSettings = mysqlTable("projects_page_settings", {
  id: int("id").primaryKey().autoincrement(),
  badge: varchar("badge", { length: 191 }),
  title: varchar("title", { length: 191 }),
  titleHighlight: varchar("title_highlight", { length: 191 }),
  description: text("description"),
  backgroundImage: varchar("background_image", { length: 500 }),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type User = typeof users.$inferSelect;
export type Product = typeof products.$inferSelect;
export type Inquiry = typeof inquiries.$inferSelect;
export type ActivityLog = typeof activityLogs.$inferSelect;
export type BoardMember = typeof boardMembers.$inferSelect;
export type NewBoardMember = typeof boardMembers.$inferInsert;
export type AboutPageSetting = typeof aboutPageSettings.$inferSelect;
export type Service = typeof services.$inferSelect;
export type NewService = typeof services.$inferInsert;
export type ServicesPageSetting = typeof servicesPageSettings.$inferSelect;
export type ProjectCategory = typeof projectCategories.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
export type ProjectsPageSetting = typeof projectsPageSettings.$inferSelect;

// 1. Sister Concerns (Subsidiaries / Divisions)
export const sisterConcerns = mysqlTable("sister_concerns", {
  id: int("id").primaryKey().autoincrement(),
  name: varchar("name", { length: 191 }).notNull(),
  code: varchar("code", { length: 50 }),
  description: text("description"),
  logo: varchar("logo", { length: 500 }),
  website: varchar("website", { length: 255 }),
  status: mysqlEnum("status", ["active", "inactive"]).default("active").notNull(),
  orderIndex: int("order_index").default(0).notNull(),
  features: json("features").$type<string[]>(),
  translations: json("translations").$type<{ bn?: { name?: string; description?: string; features?: string[] } }>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// 2. Product Categories (Linked to Sister Concern)
export const productCategories = mysqlTable("product_categories", {
  id: int("id").primaryKey().autoincrement(),
  sisterConcernId: int("sister_concern_id").notNull(),
  name: varchar("name", { length: 191 }).notNull(),
  slug: varchar("slug", { length: 191 }),
  description: text("description"),
  image: varchar("image", { length: 500 }),
  status: mysqlEnum("status", ["active", "inactive"]).default("active").notNull(),
  orderIndex: int("order_index").default(0).notNull(),
  translations: json("translations").$type<{ bn?: { name?: string; description?: string } }>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// 3. Product Sub Categories (Linked to Product Category)
export const productSubCategories = mysqlTable("product_sub_categories", {
  id: int("id").primaryKey().autoincrement(),
  productCategoryId: int("product_category_id").notNull(),
  name: varchar("name", { length: 191 }).notNull(),
  slug: varchar("slug", { length: 191 }),
  description: text("description"),
  image: varchar("image", { length: 500 }),
  status: mysqlEnum("status", ["active", "inactive"]).default("active").notNull(),
  orderIndex: int("order_index").default(0).notNull(),
  translations: json("translations").$type<{ bn?: { name?: string; description?: string } }>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// 4. Product Tree Categories (Level-3 granular categories linked to Sub Category)
export const productTreeCategories = mysqlTable("product_tree_categories", {
  id: int("id").primaryKey().autoincrement(),
  productSubCategoryId: int("product_sub_category_id").notNull(),
  name: varchar("name", { length: 191 }).notNull(),
  slug: varchar("slug", { length: 191 }),
  description: text("description"),
  status: mysqlEnum("status", ["active", "inactive"]).default("active").notNull(),
  orderIndex: int("order_index").default(0).notNull(),
  translations: json("translations").$type<{ bn?: { name?: string; description?: string } }>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// 5. Product Brands (Individual entity)
export const productBrands = mysqlTable("product_brands", {
  id: int("id").primaryKey().autoincrement(),
  name: varchar("name", { length: 191 }).notNull(),
  slug: varchar("slug", { length: 191 }),
  logo: varchar("logo", { length: 500 }),
  originCountry: varchar("origin_country", { length: 100 }),
  website: varchar("website", { length: 255 }),
  description: text("description"),
  status: mysqlEnum("status", ["active", "inactive"]).default("active").notNull(),
  orderIndex: int("order_index").default(0).notNull(),
  translations: json("translations").$type<{ bn?: { name?: string; description?: string } }>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

// 6. Product Models (Linked to Brand)
export const productModels = mysqlTable("product_models", {
  id: int("id").primaryKey().autoincrement(),
  brandId: int("brand_id").notNull(),
  name: varchar("name", { length: 191 }).notNull(),
  modelNumber: varchar("model_number", { length: 191 }),
  specifications: text("specifications"),
  description: text("description"),
  keyFeatures: json("key_features").$type<string[]>(),
  translations: json("translations").$type<{ bn?: { name?: string; specifications?: string; description?: string; key_features?: string[] } }>(),
  status: mysqlEnum("status", ["active", "inactive"]).default("active").notNull(),
  orderIndex: int("order_index").default(0).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type SisterConcern = typeof sisterConcerns.$inferSelect;
export type NewSisterConcern = typeof sisterConcerns.$inferInsert;

export type ProductCategory = typeof productCategories.$inferSelect;
export type NewProductCategory = typeof productCategories.$inferInsert;

export type ProductSubCategory = typeof productSubCategories.$inferSelect;
export type NewProductSubCategory = typeof productSubCategories.$inferInsert;

export type ProductTreeCategory = typeof productTreeCategories.$inferSelect;
export type NewProductTreeCategory = typeof productTreeCategories.$inferInsert;

export type ProductBrand = typeof productBrands.$inferSelect;
export type NewProductBrand = typeof productBrands.$inferInsert;

export type ProductModel = typeof productModels.$inferSelect;
export type NewProductModel = typeof productModels.$inferInsert;

// 7. Blogs & Articles Table
export const blogs = mysqlTable("blogs", {
  id: int("id").primaryKey().autoincrement(),
  title: varchar("title", { length: 255 }).notNull(),
  slug: varchar("slug", { length: 255 }).notNull().unique(),
  coverImage: varchar("cover_image", { length: 500 }),
  category: varchar("category", { length: 100 }).default("Solar Technology").notNull(),
  tags: json("tags").$type<string[]>(),
  excerpt: text("excerpt"),
  description: text("description"), // Rich HTML Content from Quill
  authorName: varchar("author_name", { length: 100 }).default("Solvex Editorial Team").notNull(),
  authorRole: varchar("author_role", { length: 100 }).default("Renewable Energy Specialist").notNull(),
  authorAvatar: varchar("author_avatar", { length: 500 }),
  readTime: varchar("read_time", { length: 50 }).default("4 min read").notNull(),
  status: mysqlEnum("status", ["published", "draft", "archived"]).default("published").notNull(),
  isFeatured: boolean("is_featured").default(false).notNull(),
  viewsCount: int("views_count").default(0).notNull(),
  seoTitle: varchar("seo_title", { length: 255 }),
  seoDescription: text("seo_description"),
  seoKeywords: text("seo_keywords"),
  ogImage: varchar("og_image", { length: 500 }),
  translations: json("translations").$type<{
    bn?: {
      title?: string;
      excerpt?: string;
      description?: string;
      category?: string;
      tags?: string[];
      authorName?: string;
      authorRole?: string;
      seoTitle?: string;
      seoDescription?: string;
    };
  }>(),
  publishedAt: timestamp("published_at").defaultNow().notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type Blog = typeof blogs.$inferSelect;
export type NewBlog = typeof blogs.$inferInsert;

// 8. Site Settings (Header, Footer, Contact & Social Links CMS)
export const siteSettings = mysqlTable("site_settings", {
  id: int("id").primaryKey().autoincrement(),
  contactPhone: varchar("contact_phone", { length: 100 }).default("+1 (952) 435-7106"),
  contactEmail: varchar("contact_email", { length: 150 }).default("info@solvexglobal.com"),
  supportEmail: varchar("support_email", { length: 150 }).default("help@solvexglobal.com"),
  address: varchar("address", { length: 255 }).default("12 Division Park, SKY 12546, Berlin"),
  workingHours: varchar("working_hours", { length: 255 }).default("Mon - Fri 8:00 - 18:00 / Sun 8:00 - 14:00"),
  socialLinks: json("social_links").$type<{
    facebook?: string;
    twitter?: string;
    instagram?: string;
    youtube?: string;
    linkedin?: string;
    whatsapp?: string;
  }>(),
  headerSettings: json("header_settings").$type<{
    topbarVisible?: boolean;
    workingHours?: string;
    address?: string;
    email?: string;
    phone?: string;
    followUsLabel?: string;
  }>(),
  footerSettings: json("footer_settings").$type<{
    aboutTitle?: string;
    aboutDescription?: string;
    logo?: string;
    usefulLinksTitle?: string;
    usefulLinks?: Array<{ title: string; url: string; openInNewTab?: boolean }>;
    servicesTitle?: string;
    servicesLinks?: Array<{ title: string; url: string; openInNewTab?: boolean }>;
    contactTitle?: string;
    copyrightText?: string;
    galleryTitle?: string;
    galleryImages?: Array<{ image: string; link?: string; alt?: string }>;
    bottomLinks?: Array<{ title: string; url: string }>;
  }>(),
  contactPageSettings: json("contact_page_settings").$type<{
    channelsBadge?: string;
    channelsTitle?: string;
    channelsDescription?: string;
    proposalsEmail?: string;
    salesPhoneUs?: string;
    salesPhoneEu?: string;
    complianceEmail?: string;
    slaBadge?: string;
    slaTitle?: string;
    slaDescription?: string;
    branchesBadge?: string;
    branchesTitle?: string;
    branchesSubtitle?: string;
    projectInterests?: Array<{
      id: string;
      value: string;
      label: string;
      translations?: {
        bn?: {
          label?: string;
        };
      };
    }>;
    translations?: {
      bn?: {
        channelsBadge?: string;
        channelsTitle?: string;
        channelsDescription?: string;
        slaTitle?: string;
        slaDescription?: string;
        branchesBadge?: string;
        branchesTitle?: string;
        branchesSubtitle?: string;
      };
    };
  }>(),
  branches: json("branches").$type<Array<{
    id: string;
    city: string;
    role: string;
    address: string;
    phone: string;
    email: string;
    hours: string;
    region: string;
    translations?: {
      bn?: {
        city?: string;
        role?: string;
        address?: string;
        hours?: string;
        region?: string;
      };
    };
  }>>(),
  translations: json("translations").$type<{
    bn?: {
      address?: string;
      workingHours?: string;
      aboutDescription?: string;
      followUsLabel?: string;
      usefulLinksTitle?: string;
      servicesTitle?: string;
      contactTitle?: string;
      galleryTitle?: string;
      copyrightText?: string;
      usefulLinks?: Array<{ title: string; url: string }>;
      servicesLinks?: Array<{ title: string; url: string }>;
    };
  }>(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type SiteSettings = typeof siteSettings.$inferSelect;
export type NewSiteSettings = typeof siteSettings.$inferInsert;

// Dedicated Client Testimonials Collection
export const testimonials = mysqlTable("testimonials", {
  id: int("id").primaryKey().autoincrement(),
  name: varchar("name", { length: 191 }).notNull(),
  company: varchar("company", { length: 191 }),
  role: varchar("role", { length: 191 }),
  content: text("content").notNull(),
  rating: int("rating").default(5).notNull(),
  avatar: varchar("avatar", { length: 500 }),
  status: mysqlEnum("status", ["pending", "approved", "rejected"]).default("pending").notNull(),
  orderIndex: int("order_index").default(0).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type Testimonial = typeof testimonials.$inferSelect;
export type NewTestimonial = typeof testimonials.$inferInsert;

// 9. Central Page Headers CMS (for standard and interior pages)
export const pageHeaders = mysqlTable("page_headers", {
  id: int("id").primaryKey().autoincrement(),
  pageKey: varchar("page_key", { length: 100 }).notNull().unique(),
  badge: varchar("badge", { length: 191 }),
  title: varchar("title", { length: 255 }),
  highlightText: varchar("highlight_text", { length: 191 }),
  subtitle: varchar("subtitle", { length: 255 }),
  description: text("description"),
  backgroundImage: varchar("background_image", { length: 500 }),
  translations: json("translations").$type<{
    bn?: {
      badge?: string;
      title?: string;
      highlight_text?: string;
      subtitle?: string;
      description?: string;
    };
  }>(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type PageHeader = typeof pageHeaders.$inferSelect;
export type NewPageHeader = typeof pageHeaders.$inferInsert;

// ==========================================
// 10. Solar Sizing Calculator & Sizing CMS
// ==========================================

// 10.1 Household & Commercial Appliances Catalog
export const calculatorAppliances = mysqlTable("calculator_appliances", {
  id: int("id").primaryKey().autoincrement(),
  name: varchar("name", { length: 191 }).notNull(),
  nameBn: varchar("name_bn", { length: 191 }),
  category: varchar("category", { length: 50 }).default("cooling").notNull(),
  icon: varchar("icon", { length: 50 }).default("Zap").notNull(),
  defaultUnit: mysqlEnum("default_unit", ["watt", "hp"]).default("watt").notNull(),
  defaultRating: decimal("default_rating", { precision: 10, scale: 2 }).default("65.00").notNull(),
  defaultWatts: int("default_watts").default(65).notNull(),
  defaultHours: decimal("default_hours", { precision: 4, scale: 1 }).default("6.0").notNull(),
  defaultQuantity: int("default_quantity").default(1).notNull(),
  orderIndex: int("order_index").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type CalculatorAppliance = typeof calculatorAppliances.$inferSelect;
export type NewCalculatorAppliance = typeof calculatorAppliances.$inferInsert;

// 10.2 Solar System Types (Hybrid, On-Grid, Off-Grid)
export const calculatorSolarTypes = mysqlTable("calculator_solar_types", {
  id: int("id").primaryKey().autoincrement(),
  name: varchar("name", { length: 191 }).notNull(),
  nameBn: varchar("name_bn", { length: 191 }),
  systemCode: varchar("system_code", { length: 50 }).notNull(),
  tagline: varchar("tagline", { length: 255 }),
  description: text("description"),
  descriptionBn: text("description_bn"),
  benefits: json("benefits").$type<string[]>(),
  badge: varchar("badge", { length: 50 }),
  minRecommendedWatts: int("min_recommended_watts").default(500),
  efficiencyFactor: decimal("efficiency_factor", { precision: 4, scale: 2 }).default("0.85"),
  orderIndex: int("order_index").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type CalculatorSolarType = typeof calculatorSolarTypes.$inferSelect;
export type NewCalculatorSolarType = typeof calculatorSolarTypes.$inferInsert;

// 10.3 Battery Chemistry Types (Lithium-ion LiFePO4, Tubular Lead-Acid, Gel)
export const calculatorBatteryTypes = mysqlTable("calculator_battery_types", {
  id: int("id").primaryKey().autoincrement(),
  name: varchar("name", { length: 191 }).notNull(),
  nameBn: varchar("name_bn", { length: 191 }),
  batteryCode: varchar("battery_code", { length: 50 }).notNull(),
  tagline: varchar("tagline", { length: 255 }),
  description: text("description"),
  descriptionBn: text("description_bn"),
  depthOfDischarge: int("depth_of_discharge").default(90).notNull(),
  lifespanYears: varchar("lifespan_years", { length: 50 }).default("10-15 Years"),
  cycleLife: int("cycle_life").default(6000),
  maintenance: varchar("maintenance", { length: 100 }).default("Zero Maintenance"),
  badge: varchar("badge", { length: 50 }),
  orderIndex: int("order_index").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type CalculatorBatteryType = typeof calculatorBatteryTypes.$inferSelect;
export type NewCalculatorBatteryType = typeof calculatorBatteryTypes.$inferInsert;

// 10.4 Wattage-Range Solar Recommendations & Suggested Products Linker
export const calculatorRecommendations = mysqlTable("calculator_recommendations", {
  id: int("id").primaryKey().autoincrement(),
  title: varchar("title", { length: 191 }).notNull(),
  titleBn: varchar("title_bn", { length: 191 }),
  inverterType: varchar("inverter_type", { length: 50 }).default("hybrid").notNull(),
  minWatt: int("min_watt").notNull(),
  maxWatt: int("max_watt").notNull(),
  recommendedSolarKw: decimal("recommended_solar_kw", { precision: 6, scale: 2 }).notNull(),
  recommendedPanelsCount: int("recommended_panels_count").default(3),
  recommendedPanelModel: varchar("recommended_panel_model", { length: 191 }),
  recommendedInverterKw: decimal("recommended_inverter_kw", { precision: 6, scale: 2 }).notNull(),
  recommendedInverterModel: varchar("recommended_inverter_model", { length: 191 }),
  recommendedBatteryCapacity: varchar("recommended_battery_capacity", { length: 191 }),
  packageFeatures: json("package_features").$type<string[]>(),
  description: text("description"),
  descriptionBn: text("description_bn"),
  suggestedProductIds: json("suggested_product_ids").$type<number[]>(),
  estimatedCostBdt: varchar("estimated_cost_bdt", { length: 100 }),
  estimatedCostUsd: varchar("estimated_cost_usd", { length: 100 }),
  orderIndex: int("order_index").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type CalculatorRecommendation = typeof calculatorRecommendations.$inferSelect;
export type NewCalculatorRecommendation = typeof calculatorRecommendations.$inferInsert;

// 10.5 Solar Installation Areas & Dynamic Services
export interface AreaServiceItem {
  id?: string;
  name: string;
  price: number;
}

export const calculatorAreas = mysqlTable("calculator_areas", {
  id: int("id").primaryKey().autoincrement(),
  inverterId: int("inverter_id"),
  name: varchar("name", { length: 191 }).notNull(),
  nameBn: varchar("name_bn", { length: 191 }),
  minWatt: int("min_watt").default(0),
  maxWatt: int("max_watt").default(0),
  services: json("services").$type<AreaServiceItem[]>(),
  orderIndex: int("order_index").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type CalculatorArea = typeof calculatorAreas.$inferSelect;
export type NewCalculatorArea = typeof calculatorAreas.$inferInsert;

// 10.6 Solar Panels Catalog
export const calculatorPanels = mysqlTable("calculator_panels", {
  id: int("id").primaryKey().autoincrement(),
  inverterId: int("inverter_id"),
  areaId: int("area_id"),
  name: varchar("name", { length: 191 }).notNull(),
  nameBn: varchar("name_bn", { length: 191 }),
  model: varchar("model", { length: 191 }),
  minWatt: int("min_watt").default(0),
  maxWatt: int("max_watt").default(0),
  wattage: int("wattage").default(580),
  priceBdt: varchar("price_bdt", { length: 100 }),
  priceUsd: varchar("price_usd", { length: 100 }),
  features: json("features").$type<string[]>(),
  efficiency: varchar("efficiency", { length: 50 }),
  warrantyYears: varchar("warranty_years", { length: 50 }).default("25 Years"),
  description: text("description"),
  descriptionBn: text("description_bn"),
  orderIndex: int("order_index").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type CalculatorPanel = typeof calculatorPanels.$inferSelect;
export type NewCalculatorPanel = typeof calculatorPanels.$inferInsert;

// ==========================================
// 11. Expense Management
// ==========================================
export const expenses = mysqlTable("expenses", {
  id: int("id").primaryKey().autoincrement(),
  title: varchar("title", { length: 191 }).notNull(),
  category: varchar("category", { length: 100 }).default("General").notNull(),
  amount: decimal("amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  currency: varchar("currency", { length: 10 }).default("BDT").notNull(),
  expenseDate: varchar("expense_date", { length: 20 }).notNull(),
  paymentMethod: varchar("payment_method", { length: 50 }).default("cash").notNull(),
  vendor: varchar("vendor", { length: 191 }),
  referenceNo: varchar("reference_no", { length: 100 }),
  receiptUrl: varchar("receipt_url", { length: 500 }),
  status: mysqlEnum("status", ["pending", "approved", "paid", "rejected"]).default("paid").notNull(),
  notes: text("notes"),
  createdBy: int("created_by"),
  createdByName: varchar("created_by_name", { length: 191 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export type Expense = typeof expenses.$inferSelect;
export type NewExpense = typeof expenses.$inferInsert;

// ==========================================
// 12. Customers & Sales POS System
// ==========================================
export const customers = mysqlTable("customers", {
  id: int("id").primaryKey().autoincrement(),
  customerCode: varchar("customer_code", { length: 50 }).notNull().unique(),
  name: varchar("name", { length: 191 }).notNull(),
  phone: varchar("phone", { length: 50 }).notNull(),
  email: varchar("email", { length: 191 }),
  company: varchar("company", { length: 191 }),
  address: text("address"),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export const sales = mysqlTable("sales", {
  id: int("id").primaryKey().autoincrement(),
  invoiceNo: varchar("invoice_no", { length: 50 }).notNull().unique(),
  customerId: int("customer_id"),
  customerCode: varchar("customer_code", { length: 50 }),
  customerName: varchar("customer_name", { length: 191 }).notNull(),
  customerPhone: varchar("customer_phone", { length: 50 }),
  customerEmail: varchar("customer_email", { length: 191 }),
  customerCompany: varchar("customer_company", { length: 191 }),
  customerAddress: text("customer_address"),
  saleDate: varchar("sale_date", { length: 20 }).notNull(),
  grossTotal: decimal("gross_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  lineDiscountTotal: decimal("line_discount_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  saleDiscountType: mysqlEnum("sale_discount_type", ["amount", "percent"]).default("amount").notNull(),
  saleDiscountValue: decimal("sale_discount_value", { precision: 12, scale: 2 }).default("0.00").notNull(),
  saleDiscountAmount: decimal("sale_discount_amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  netTotal: decimal("net_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  paidAmount: decimal("paid_amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  dueAmount: decimal("due_amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  totalCost: decimal("total_cost", { precision: 12, scale: 2 }).default("0.00").notNull(),
  totalProfit: decimal("total_profit", { precision: 12, scale: 2 }).default("0.00").notNull(),
  paymentMethod: varchar("payment_method", { length: 50 }).default("cash").notNull(),
  paymentStatus: mysqlEnum("payment_status", ["paid", "partial", "due"]).default("paid").notNull(),
  notes: text("notes"),
  createdBy: int("created_by"),
  createdByName: varchar("created_by_name", { length: 191 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export const saleItems = mysqlTable("sale_items", {
  id: int("id").primaryKey().autoincrement(),
  saleId: int("sale_id").notNull(),
  productId: int("product_id"),
  productTitle: varchar("product_title", { length: 191 }).notNull(),
  productSku: varchar("product_sku", { length: 100 }),
  productCategory: varchar("product_category", { length: 100 }),
  purchasePrice: decimal("purchase_price", { precision: 12, scale: 2 }).default("0.00").notNull(),
  unitPrice: decimal("unit_price", { precision: 12, scale: 2 }).default("0.00").notNull(),
  quantity: int("quantity").default(1).notNull(),
  discountType: mysqlEnum("discount_type", ["amount", "percent"]).default("amount").notNull(),
  discountValue: decimal("discount_value", { precision: 12, scale: 2 }).default("0.00").notNull(),
  discountAmount: decimal("discount_amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  lineTotal: decimal("line_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  lineProfit: decimal("line_profit", { precision: 12, scale: 2 }).default("0.00").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type Customer = typeof customers.$inferSelect;
export type NewCustomer = typeof customers.$inferInsert;
export type Sale = typeof sales.$inferSelect;
export type NewSale = typeof sales.$inferInsert;
export type SaleItem = typeof saleItems.$inferSelect;
export type NewSaleItem = typeof saleItems.$inferInsert;

// ==========================================
// 13. Suppliers, Purchases & Payment History
// ==========================================
export const suppliers = mysqlTable("suppliers", {
  id: int("id").primaryKey().autoincrement(),
  supplierCode: varchar("supplier_code", { length: 50 }).notNull().unique(),
  name: varchar("name", { length: 191 }).notNull(),
  company: varchar("company", { length: 191 }),
  phone: varchar("phone", { length: 50 }).notNull(),
  email: varchar("email", { length: 191 }),
  address: text("address"),
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export const purchases = mysqlTable("purchases", {
  id: int("id").primaryKey().autoincrement(),
  invoiceNo: varchar("invoice_no", { length: 50 }).notNull().unique(),
  supplierRefNo: varchar("supplier_ref_no", { length: 100 }),
  supplierId: int("supplier_id"),
  supplierCode: varchar("supplier_code", { length: 50 }),
  supplierName: varchar("supplier_name", { length: 191 }).notNull(),
  supplierCompany: varchar("supplier_company", { length: 191 }),
  supplierPhone: varchar("supplier_phone", { length: 50 }),
  supplierEmail: varchar("supplier_email", { length: 191 }),
  supplierAddress: text("supplier_address"),
  purchaseDate: varchar("purchase_date", { length: 20 }).notNull(),
  itemsGrossTotal: decimal("items_gross_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  lineDiscountTotal: decimal("line_discount_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  extraCosts: json("extra_costs").$type<Array<{ key: string; amount: number }>>(),
  extraCostTotal: decimal("extra_cost_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  purchaseDiscountType: mysqlEnum("purchase_discount_type", ["amount", "percent"]).default("amount").notNull(),
  purchaseDiscountValue: decimal("purchase_discount_value", { precision: 12, scale: 2 }).default("0.00").notNull(),
  purchaseDiscountAmount: decimal("purchase_discount_amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  netTotal: decimal("net_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  paidAmount: decimal("paid_amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  dueAmount: decimal("due_amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  paymentMethod: varchar("payment_method", { length: 50 }).default("cash").notNull(),
  paymentStatus: mysqlEnum("payment_status", ["paid", "partial", "due"]).default("paid").notNull(),
  receiveStatus: mysqlEnum("receive_status", ["pending", "received"]).default("pending").notNull(),
  receivedAt: timestamp("received_at"),
  receivedBy: int("received_by"),
  receivedByName: varchar("received_by_name", { length: 191 }),
  notes: text("notes"),
  createdBy: int("created_by"),
  createdByName: varchar("created_by_name", { length: 191 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().onUpdateNow().notNull(),
});

export const purchaseItems = mysqlTable("purchase_items", {
  id: int("id").primaryKey().autoincrement(),
  purchaseId: int("purchase_id").notNull(),
  productId: int("product_id"),
  isNewProduct: boolean("is_new_product").default(false).notNull(),
  productTitle: varchar("product_title", { length: 191 }).notNull(),
  productSku: varchar("product_sku", { length: 100 }),
  productCategory: varchar("product_category", { length: 100 }),
  unitPurchasePrice: decimal("unit_purchase_price", { precision: 12, scale: 2 }).default("0.00").notNull(),
  unitSellingPrice: decimal("unit_selling_price", { precision: 12, scale: 2 }).default("0.00").notNull(),
  quantity: int("quantity").default(1).notNull(),
  discountType: mysqlEnum("discount_type", ["amount", "percent"]).default("amount").notNull(),
  discountValue: decimal("discount_value", { precision: 12, scale: 2 }).default("0.00").notNull(),
  discountAmount: decimal("discount_amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  lineTotal: decimal("line_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const supplierPayments = mysqlTable("supplier_payments", {
  id: int("id").primaryKey().autoincrement(),
  supplierId: int("supplier_id").notNull(),
  purchaseId: int("purchase_id"),
  invoiceNo: varchar("invoice_no", { length: 50 }),
  paymentType: mysqlEnum("payment_type", ["initial", "due_settlement", "purchase_return"]).default("due_settlement").notNull(),
  amount: decimal("amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  paymentDate: varchar("payment_date", { length: 20 }).notNull(),
  paymentMethod: varchar("payment_method", { length: 50 }).default("cash").notNull(),
  referenceNo: varchar("reference_no", { length: 100 }),
  notes: text("notes"),
  recordedBy: int("recorded_by"),
  recordedByName: varchar("recorded_by_name", { length: 191 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type Supplier = typeof suppliers.$inferSelect;
export type NewSupplier = typeof suppliers.$inferInsert;
export type Purchase = typeof purchases.$inferSelect;
export type NewPurchase = typeof purchases.$inferInsert;
export type PurchaseItem = typeof purchaseItems.$inferSelect;
export type NewPurchaseItem = typeof purchaseItems.$inferInsert;
export type SupplierPayment = typeof supplierPayments.$inferSelect;
export type NewSupplierPayment = typeof supplierPayments.$inferInsert;

// ==========================================
// 14. Purchase Returns (Auto-Adjusting)
// ==========================================
export const purchaseReturns = mysqlTable("purchase_returns", {
  id: int("id").primaryKey().autoincrement(),
  returnNo: varchar("return_no", { length: 50 }).notNull().unique(),
  purchaseId: int("purchase_id").notNull(),
  invoiceNo: varchar("invoice_no", { length: 50 }).notNull(),
  supplierId: int("supplier_id"),
  supplierCode: varchar("supplier_code", { length: 50 }),
  supplierName: varchar("supplier_name", { length: 191 }).notNull(),
  supplierPhone: varchar("supplier_phone", { length: 50 }),
  returnDate: varchar("return_date", { length: 20 }).notNull(),
  totalReturnAmount: decimal("total_return_amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  dueReduced: decimal("due_reduced", { precision: 12, scale: 2 }).default("0.00").notNull(),
  refundAmount: decimal("refund_amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  refundCollected: decimal("refund_collected", { precision: 12, scale: 2 }).default("0.00").notNull(),
  refundDue: decimal("refund_due", { precision: 12, scale: 2 }).default("0.00").notNull(),
  refundStatus: mysqlEnum("refund_status", ["none", "pending", "partial", "collected"]).default("none").notNull(),
  refundMethod: varchar("refund_method", { length: 50 }).default("cash").notNull(),
  poNetBefore: decimal("po_net_before", { precision: 12, scale: 2 }).default("0.00").notNull(),
  poNetAfter: decimal("po_net_after", { precision: 12, scale: 2 }).default("0.00").notNull(),
  poDueBefore: decimal("po_due_before", { precision: 12, scale: 2 }).default("0.00").notNull(),
  poDueAfter: decimal("po_due_after", { precision: 12, scale: 2 }).default("0.00").notNull(),
  reason: varchar("reason", { length: 191 }).default("Damaged").notNull(),
  notes: text("notes"),
  recordedBy: int("recorded_by"),
  recordedByName: varchar("recorded_by_name", { length: 191 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const purchaseReturnItems = mysqlTable("purchase_return_items", {
  id: int("id").primaryKey().autoincrement(),
  returnId: int("return_id").notNull(),
  purchaseItemId: int("purchase_item_id"),
  productId: int("product_id"),
  productTitle: varchar("product_title", { length: 191 }).notNull(),
  productSku: varchar("product_sku", { length: 100 }),
  unitCost: decimal("unit_cost", { precision: 12, scale: 2 }).default("0.00").notNull(),
  quantity: int("quantity").default(1).notNull(),
  lineTotal: decimal("line_total", { precision: 12, scale: 2 }).default("0.00").notNull(),
  reason: varchar("reason", { length: 191 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type PurchaseReturn = typeof purchaseReturns.$inferSelect;
export type NewPurchaseReturn = typeof purchaseReturns.$inferInsert;
export type PurchaseReturnItem = typeof purchaseReturnItems.$inferSelect;
export type NewPurchaseReturnItem = typeof purchaseReturnItems.$inferInsert;

export const returnRefundCollections = mysqlTable("return_refund_collections", {
  id: int("id").primaryKey().autoincrement(),
  returnId: int("return_id").notNull(),
  returnNo: varchar("return_no", { length: 50 }).notNull(),
  supplierId: int("supplier_id"),
  amount: decimal("amount", { precision: 12, scale: 2 }).default("0.00").notNull(),
  collectionDate: varchar("collection_date", { length: 20 }).notNull(),
  paymentMethod: varchar("payment_method", { length: 50 }).default("cash").notNull(),
  referenceNo: varchar("reference_no", { length: 100 }),
  notes: text("notes"),
  recordedBy: int("recorded_by"),
  recordedByName: varchar("recorded_by_name", { length: 191 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type ReturnRefundCollection = typeof returnRefundCollections.$inferSelect;
export type NewReturnRefundCollection = typeof returnRefundCollections.$inferInsert;


